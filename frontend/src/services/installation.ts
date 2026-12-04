import type { InstallationSettings } from './installationSettings'

/**
 * The validated installation settings, inlined by `vite.config.ts` (`define`). In a build,
 * `playerBaseUrl` is `""` and `songDelete` is `off`. Import this, not `__INSTALLATION__`, so the
 * rest of the app has one place that touches the build-time global.
 */
export const installation: InstallationSettings = __INSTALLATION__

/** True only under the Vite dev server (Slice 2A guard); false in every build and preview. */
export const designerWritesEnabled: boolean = __DESIGNER_WRITES__
