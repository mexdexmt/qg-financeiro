export const USER_THEMES = ['light', 'dark'] as const;
export type UserTheme = (typeof USER_THEMES)[number];

export const NOTE_FORMATS = ['sticky', 'document'] as const;
export type NoteFormat = (typeof NOTE_FORMATS)[number];

export const MAX_NOTE_CONTENT_LENGTH = 20_000 as const;
export const MAX_ACCOUNT_POCKETS = 20 as const;
export const MAX_POCKET_NAME_LENGTH = 80 as const;
export const MAX_POCKET_NOTE_LENGTH = 280 as const;
export const MAX_POCKET_SORT_ORDER = 100 as const;
export const MAX_POCKET_CENTS = 10_000_000_000_000 as const; // R$ 100 billion

// Frontend UX Timing & Physics Constants (shared contract for ui-builder & qa-tester)
export const NOTE_PREVIEW_DELAY_MS = 5_000 as const;
export const NOTE_PREVIEW_INDICATOR_DELAY_MS = 1_000 as const;
export const WHEEL_DELTA_THRESHOLD = 30 as const;
export const CARD_DECK_LOCK_DURATION_MS = 550 as const;
