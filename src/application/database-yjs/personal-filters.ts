import { fromUint8Array, toUint8Array } from 'js-base64';
import { useContext, useEffect, useMemo } from 'react';
import * as Y from 'yjs';

import { useDatabaseFields, useDatabaseViewId } from '@/application/database-yjs/context';
import { FieldType, FilterType } from '@/application/database-yjs/database.type';
import { getTypeOptions, parseSelectOptionTypeOptions } from '@/application/database-yjs/fields';
import { getTokenParsed } from '@/application/session/token';
import { YDatabaseField, YDatabaseFields, YDatabaseFilter, YDatabaseFilters, YjsDatabaseKey } from '@/application/types';
import { AFConfigContext } from '@/components/main/app.hooks';
import { Log } from '@/utils/log';

const STORAGE_KEY_PREFIX = 'appflowy.personal-filters.v1:';
const ANONYMOUS_STORE_ID = 'anonymous';
const REMOTE_ORIGIN = 'personal-filters:storage-event';

/**
 * Database view filters are personal: each account keeps its own filters per view in a
 * local Y.Doc persisted to this browser's localStorage, never in the shared database doc,
 * so one member's filter no longer changes the board for everyone.
 * Filters keep the exact Y.Map shape of the shared `view.filters` array, so filter
 * evaluation and the filter UI work on them unchanged.
 */
export class PersonalFilterStore {
  private readonly doc = new Y.Doc();
  private readonly storageKey: string | null;

  constructor(accountId: string | null) {
    this.storageKey = accountId ? `${STORAGE_KEY_PREFIX}${accountId}` : null;
    this.load();
    this.doc.on('update', () => this.persist());

    if (this.storageKey && typeof window !== 'undefined') {
      window.addEventListener('storage', this.onStorage);
    }
  }

  // A root-level type per view: getting it writes nothing, and two tabs creating it concurrently merge by name.
  filtersFor(viewId: string): YDatabaseFilters {
    return this.doc.getArray(viewId) as YDatabaseFilters;
  }

  private load() {
    if (!this.storageKey) return;

    try {
      const stored = window.localStorage.getItem(this.storageKey);

      if (stored) Y.applyUpdate(this.doc, toUint8Array(stored));
    } catch (error) {
      Log.debug('[PersonalFilterStore.load] failed to restore personal filters, starting empty', {
        storageKey: this.storageKey,
        error,
      });
    }
  }

  private persist() {
    if (!this.storageKey) return;

    try {
      window.localStorage.setItem(this.storageKey, fromUint8Array(Y.encodeStateAsUpdate(this.doc)));
    } catch (error) {
      // Quota exceeded or storage disabled (private mode): filters keep working for this session.
      Log.debug('[PersonalFilterStore.persist] failed to save personal filters', {
        storageKey: this.storageKey,
        error,
      });
    }
  }

  // Another tab of the same account saved its state: merge it so both tabs converge (Yjs CRDT merge).
  private onStorage = (event: StorageEvent) => {
    if (event.key !== this.storageKey || !event.newValue) return;

    try {
      Y.applyUpdate(this.doc, toUint8Array(event.newValue), REMOTE_ORIGIN);
    } catch (error) {
      Log.debug('[PersonalFilterStore.onStorage] failed to merge personal filters from another tab', {
        storageKey: this.storageKey,
        error,
      });
    }
  };
}

// In memory on purpose: a row this tab created stays visible under a filter it doesn't match,
// so the creator can see and fill it in, and the filter applies again after a reload.
const rowsCreatedInThisTab = new Set<string>();

export function keepRowVisibleInThisTab(rowId: string) {
  rowsCreatedInThisTab.add(rowId);
}

export function isRowCreatedInThisTab(rowId: string) {
  return rowsCreatedInThisTab.has(rowId);
}

const stores = new Map<string, PersonalFilterStore>();

export function getPersonalFilterStore(accountId: string | undefined): PersonalFilterStore {
  const id = accountId || ANONYMOUS_STORE_ID;
  let store = stores.get(id);

  if (!store) {
    store = new PersonalFilterStore(accountId || null);
    stores.set(id, store);
  }

  return store;
}

export function usePersonalFilterStore(): PersonalFilterStore {
  const isAuthenticated = useContext(AFConfigContext)?.isAuthenticated ?? false;
  // ASSUMPTION: the token's user id is the account uuid (AppConfig keys db.users by it). Read synchronously
  // because currentUser loads async from IndexedDB, which would route first-render writes to the anonymous store.
  const accountId = useMemo(() => (isAuthenticated ? getTokenParsed()?.user?.id : undefined), [isAuthenticated]);

  return getPersonalFilterStore(accountId);
}

export function useViewFilters(viewId: string | undefined): YDatabaseFilters | undefined {
  const store = usePersonalFilterStore();

  return viewId ? store.filtersFor(viewId) : undefined;
}

export function useActiveViewFilters(): YDatabaseFilters | undefined {
  return useViewFilters(useDatabaseViewId());
}

function selectOptionIds(field: YDatabaseField): Set<string> {
  return new Set((parseSelectOptionTypeOptions(field)?.options ?? []).map((option) => option.id));
}

function isFilterNode(node: unknown): node is YDatabaseFilter {
  return node instanceof Y.Map;
}

/**
 * Drops filters whose field was deleted and select-option ids that no longer exist.
 * Deleting a field or option only cleans the deleting user's filters; everyone else's
 * personal filters are repaired here when they open the view.
 */
export function prunePersonalFilters(filters: YDatabaseFilters, fields: YDatabaseFields) {
  // ASSUMPTION: an empty fields map means the database doc has not synced yet, not that every field was deleted.
  if (fields.size === 0) return;

  const pruneList = (list: Y.Array<unknown>) => {
    for (let index = list.length - 1; index >= 0; index--) {
      const node = list.get(index);

      if (!isFilterNode(node)) continue;

      const filterType = Number(node.get(YjsDatabaseKey.filter_type));

      if (filterType === FilterType.And || filterType === FilterType.Or) {
        const children = node.get(YjsDatabaseKey.children);

        if (children instanceof Y.Array) pruneList(children);
        continue;
      }

      const field = fields.get(node.get(YjsDatabaseKey.field_id));

      if (!field) {
        list.delete(index);
        continue;
      }

      const fieldType = Number(field.get(YjsDatabaseKey.type));

      if (fieldType !== FieldType.SingleSelect && fieldType !== FieldType.MultiSelect) continue;

      const content = node.get(YjsDatabaseKey.content);

      if (typeof content !== 'string' || !content) continue;

      // ASSUMPTION: a select field without its type-option content is still syncing; an empty options list is real.
      if (!getTypeOptions(field)?.get(YjsDatabaseKey.content)) continue;

      const validIds = selectOptionIds(field);
      const optionIds = content.split(',').filter((id) => id.trim() !== '');
      const keptIds = optionIds.filter((id) => validIds.has(id));

      if (keptIds.length !== optionIds.length) {
        node.set(YjsDatabaseKey.content, keptIds.join(','));
      }
    }
  };

  const doc = filters.doc;

  if (doc) {
    doc.transact(() => pruneList(filters as Y.Array<unknown>));
  } else {
    pruneList(filters as Y.Array<unknown>);
  }
}

export function usePrunePersonalFilters(viewId: string | undefined) {
  const filters = useViewFilters(viewId);
  const fields = useDatabaseFields();

  useEffect(() => {
    if (!filters || !fields) return;

    const prune = () => prunePersonalFilters(filters, fields);

    prune();
    fields.observeDeep(prune);

    return () => fields.unobserveDeep(prune);
  }, [filters, fields]);
}
