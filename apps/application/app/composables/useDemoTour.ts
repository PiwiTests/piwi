import { stopCopy, tourCopyFor, type TourCopy } from '~/utils/demo-tour/copy';
import { DEFAULT_TOUR_LANGUAGE, pickTourLanguage, type TourLanguage } from '~/utils/demo-tour/languages';
import { TOUR_PROFILES } from '~/utils/demo-tour/profiles';
import { readTourPromptState, TOUR_PROMPT_STORAGE_KEY, type TourPromptState } from '~/utils/demo-tour/prompt-state';
import type { TourProfile, TourProfileId } from '~/utils/demo-tour/types';
import type { GuideRun } from '~/utils/guide/types';
import { fillGuideText } from '~/utils/guide/markup';
import { DEFAULT_DEMO_USER_ID, findDemoUser } from '~/demo/demo-users';
import { InstanceRole } from '#shared/permissions';

/** A key of the tour's own words, the `ui` block of the copy files. */
type TourUiKey = keyof TourCopy['ui'];

function readStoredState(): TourPromptState {
  try {
    return readTourPromptState(localStorage.getItem(TOUR_PROMPT_STORAGE_KEY));
  } catch {
    return {};
  }
}

/** Merges `patch` into the stored state. */
function remember(patch: TourPromptState): void {
  try {
    localStorage.setItem(TOUR_PROMPT_STORAGE_KEY, JSON.stringify({ ...readStoredState(), ...patch }));
  } catch {
    // No storage (private browsing, blocked site data): the choice lasts for this visit.
  }
}

/** The stored tour language, else the first tour language the browser prefers. */
function preferredTourLanguage(): TourLanguage {
  const stored = readStoredState().language;
  if (stored) return stored;
  return pickTourLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

/** A role's tour as the guide engine runs it, in `language`: its stops with their copy, and the tour's own words. */
function tourGuide(profile: TourProfile, language: TourLanguage, onFinish: () => void): GuideRun {
  const { next, back, done, close, docs, path, progress } = tourCopyFor(language).ui;
  return {
    id: `demo-tour-${profile.id}`,
    lang: language,
    stops: profile.stops.map((stop) => {
      const words = stopCopy(language, profile.id, stop.id);
      return {
        id: stop.id,
        anchor: stop.anchor,
        route: stop.route,
        title: words?.title ?? '',
        body: words?.body ?? '',
        points: stop.points?.map((part) => ({ part, text: words?.points?.[part] ?? '' })),
        doc: stop.doc,
        side: stop.side,
        align: stop.align,
      };
    }),
    words: { next, back, done, close, docs, path, progress },
    dataset: { tourProfile: profile.id },
    onFinish,
  };
}

/**
 * The demo's guided tour: the prompt's state, what the browser decided about it
 * (`localStorage['piwi-demo-tour']`), the tour language, and starting a role's
 * tour, which the guide engine (`useGuide`) runs across the pages of its stops.
 */
export function useDemoTour() {
  const toast = useToast();
  const guide = useGuide();
  const config = useRuntimeConfig();
  const { authState, setDemoUser } = useAuth();

  const language = useState<TourLanguage>('demo-tour-language', () =>
    import.meta.client ? preferredTourLanguage() : DEFAULT_TOUR_LANGUAGE,
  );
  const promptOpen = useState('demo-tour-prompt-open', () => false);

  const copy = computed(() => tourCopyFor(language.value));

  /** One of the tour's own words, in the tour language. */
  function t(key: TourUiKey): string {
    return copy.value.ui[key];
  }

  /** Takes the stored language, or the browser's; the server renders in English. */
  function restoreLanguage(): void {
    language.value = preferredTourLanguage();
  }

  function setLanguage(next: TourLanguage): void {
    language.value = next;
    remember({ language: next });
  }

  /** Shows the prompt, ending a running tour. */
  function openPrompt(): void {
    guide.stop();
    promptOpen.value = true;
  }

  /** **Later**: closes the prompt, which opens by itself again on a visit a day later. */
  function snooze(): void {
    promptOpen.value = false;
    remember({ decision: 'snoozed', decidedAt: Date.now() });
  }

  /** **×**: closes the prompt for good; the banner button still opens it. */
  function dismiss(): void {
    promptOpen.value = false;
    remember({ decision: 'dismissed', decidedAt: Date.now() });
  }

  /** **Done** on the last stop: says where the other tours are. */
  function finished(tourLanguage: TourLanguage): void {
    const words = tourCopyFor(tourLanguage).ui;
    toast.add({
      title: words.finishedTitle,
      description: words.finishedBody,
      color: 'neutral',
      icon: 'i-lucide-compass',
    });
  }

  /**
   * Whether the demo acts as a persona other than the administrator. Tours visit every project, so one starts as the
   * administrator: picking it as another persona switches the demo first.
   */
  const actsAsRestrictedPersona = computed(
    () => Boolean(config.public.demoMode) && authState.value.user?.role !== InstanceRole.ADMINISTRATOR,
  );

  /** The administrator persona a tour runs as. */
  const tourPersonaName = findDemoUser(DEFAULT_DEMO_USER_ID).name;

  /** Starts a role's tour at its first stop, switching the demo to the administrator first when it acts as another persona. */
  async function start(profileId: TourProfileId): Promise<void> {
    const profile = TOUR_PROFILES.find((p) => p.id === profileId);
    if (import.meta.server || !profile) return;
    promptOpen.value = false;
    if (actsAsRestrictedPersona.value) {
      remember({ decision: 'started', decidedAt: Date.now(), pendingTour: profileId });
      setDemoUser(DEFAULT_DEMO_USER_ID);
      return;
    }
    remember({ decision: 'started', decidedAt: Date.now() });
    const tourLanguage = language.value;
    await guide.start(tourGuide(profile, tourLanguage, () => finished(tourLanguage)));
  }

  /** Starts the tour picked before the switch to the administrator, and says the demo now acts as them. */
  async function resumePending(): Promise<void> {
    const pending = readStoredState().pendingTour;
    if (!pending) return;
    remember({ pendingTour: undefined });
    if (actsAsRestrictedPersona.value) return;
    const words = copy.value.ui;
    toast.add({
      title: fillGuideText(words.switchedTitle, { name: tourPersonaName }),
      description: words.switchedBody,
      color: 'neutral',
      icon: 'i-lucide-user-round-cog',
    });
    await start(pending);
  }

  return {
    language: readonly(language),
    promptOpen: readonly(promptOpen),
    isRunning: guide.isRunning,
    copy,
    t,
    restoreLanguage,
    setLanguage,
    openPrompt,
    snooze,
    dismiss,
    start,
    resumePending,
    actsAsRestrictedPersona,
    tourPersonaName,
    stop: guide.stop,
    /** What this browser decided about the prompt, from `localStorage`. */
    storedState: readStoredState,
  };
}
