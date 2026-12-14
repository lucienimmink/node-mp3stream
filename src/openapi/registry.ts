import type { OperationId } from "./operation.ts";

export type OperationImplementations = Record<OperationId, unknown>;

export const operationImplementations = {
  authenticate: "authenticate",
  refreshAccessToken: "refreshAccessToken",
  checkLogin: "checkLogin",
  getPublicKey: "getPublicKey",
  createMediaResource: "createMediaResource",
  streamMediaResource: "streamMediaResource",
  startLibraryScan: "startLibraryScan",
  getScanProgress: "getScanProgress",
  subscribeToEvents: "subscribeToEvents",
  findCachedImage: "findCachedImage",
  uploadCachedImage: "uploadCachedImage",
  proxyImage: "proxyImage",
  getPlaybackTargets: "getPlaybackTargets",
  discoverPlaybackTargets: "discoverPlaybackTargets",
  loadPlaybackMedia: "loadPlaybackMedia",
  playPlaybackTarget: "playPlaybackTarget",
  pausePlaybackTarget: "pausePlaybackTarget",
  stopPlaybackTarget: "stopPlaybackTarget",
  seekPlaybackTarget: "seekPlaybackTarget",
  setPlaybackTargetVolume: "setPlaybackTargetVolume",
  getPlaybackTargetState: "getPlaybackTargetState",
  listPlugins: "listPlugins",
  installPlugin: "installPlugin",
  setPluginEnabled: "setPluginEnabled",
  removePlugin: "removePlugin",
  getPluginFile: "getPluginFile",
  getVersion: "getVersion",
} satisfies OperationImplementations;
