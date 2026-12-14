/// <reference types="vite/client" />

import type { SkillshelfApi } from '@shared/contracts';

declare global {
  interface Window {
    /** Injected by the Electron preload bridge. May be absent outside the desktop shell. */
    skillshelf?: SkillshelfApi;
  }
}

export {};
