/// <reference types="vite/client" />

/** Injected by vite.config.ts (dev only). The URL and a flag, never the token itself. */
declare const __HA_DEV_URL__: string
declare const __HA_DEV_TOKEN_SET__: boolean

/** Injected by vite.config.ts: the validated installation settings (non-secret). In a build, playerBaseUrl is "" and songDelete is "off". */
declare const __INSTALLATION__: import('./services/installationSettings').InstallationSettings
/** Injected by vite.config.ts: true in `yarn dev` (Slice 2A), false in every build and preview. */
declare const __DESIGNER_WRITES__: boolean

/** Injected by vite.config.ts (HACLS build only): use the integration's same-origin authenticated views, no pasted token. */
declare const __HA_SESSION_MODE__: boolean
/** Injected by vite.config.ts (HACLS build only): base for the authenticated views, e.g. "/api". */
declare const __HA_SESSION_BASE__: string

/** Injected by vite.config.ts (`DEMO_PAGES=1`): static GitHub Pages demo of the 3D house + song. */
declare const __DEMO_PAGES__: boolean
