import type { CiRunVariableName, CiRunVariableOffer, CiRunVariables } from '#shared/ci-run-variables';

/** The reads on their way, by project: the buttons that mount together share one. */
const reading = new Map<number, Promise<void>>();

function idOf(raw: number | string | null | undefined): number | null {
  const value = Number(raw ?? Number.NaN);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * CI's time zone and locale offered as the project's run variables (`GET /api/projects/:id/ci-run-variables`), read in
 * the browser each time a component using it mounts, for a viewer who manages the project, and nothing for anyone
 * else; the components that mount together share one read, and show the last answer while the next comes. `offer(name)`
 * is the offer of `TZ` or `LANG`, null when there is none. `forget(id)` drops what was read, once the run variables are
 * saved.
 */
export function useCiRunVariables(projectId: MaybeRefOrGetter<number | string | null | undefined> = null) {
  const store = useState<Record<number, CiRunVariables>>('ci-run-variables', () => ({}));
  const { can } = useAuth();
  const id = computed(() => idOf(toValue(projectId)));
  const allowed = computed(() => id.value != null && can('project:manage', id.value));

  function read(project: number): Promise<void> {
    let asked = reading.get(project);
    if (!asked) {
      asked = $fetch<CiRunVariables>(`/api/projects/${project}/ci-run-variables`)
        .then((answer) => {
          store.value = { ...store.value, [project]: answer };
        })
        .catch(() => {
          // A failed read offers nothing.
        })
        .finally(() => reading.delete(project));
      reading.set(project, asked);
    }
    return asked;
  }

  if (import.meta.client) {
    onMounted(() => {
      watch(
        [id, allowed],
        ([project, may]) => {
          if (project != null && may) void read(project);
        },
        { immediate: true },
      );
    });
  }

  const answer = computed<CiRunVariables | null>(() =>
    id.value != null && allowed.value ? (store.value[id.value] ?? null) : null,
  );

  function offer(name: CiRunVariableName): CiRunVariableOffer | null {
    return answer.value?.offers.find((o) => o.name === name) ?? null;
  }

  function forget(project: number) {
    const { [project]: _, ...rest } = store.value;
    store.value = rest;
  }

  return { answer, offer, forget };
}
