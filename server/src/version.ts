import { BUILD_INFO } from "./build-info";

/** Root package.json version, stamped at build time (see build-info.ts). */
export const APP_VERSION = BUILD_INFO.version;
