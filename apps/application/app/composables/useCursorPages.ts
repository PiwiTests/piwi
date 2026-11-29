import type { Ref } from 'vue';

/**
 * A list read a page at a time through a cursor, newest first: `load()` reads its first page again, `load(true)` the
 * next one. An answer to an older request (another filter) is dropped, and a first page that fails empties the list,
 * so the next page is never asked with another filter's cursor.
 */
export function useCursorPages<T>(
  fetchPage: (before: number | null) => Promise<{ items: T[]; nextCursor: number | null }>,
  failMessage: string,
) {
  const items = ref([]) as Ref<T[]>;
  const nextCursor = ref<number | null>(null);
  const loading = ref(false);
  const failed = ref<string | null>(null);
  let latest = 0;

  async function load(more = false) {
    const request = ++latest;
    loading.value = true;
    failed.value = null;
    try {
      const answer = await fetchPage(more ? nextCursor.value : null);
      if (request !== latest) return;
      items.value = more ? [...items.value, ...answer.items] : answer.items;
      nextCursor.value = answer.nextCursor;
    } catch (e) {
      if (request !== latest) return;
      failed.value = errorMessage(e, failMessage);
      if (!more) {
        items.value = [];
        nextCursor.value = null;
      }
    } finally {
      if (request === latest) loading.value = false;
    }
  }

  return { items, nextCursor, loading, failed, load };
}
