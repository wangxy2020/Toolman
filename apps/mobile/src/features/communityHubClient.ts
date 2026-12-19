/**
 * Lightweight Community Hub HTTP client for mobile list views and publish.
 * Desktop uses Electron IPC → Hub; mobile hits Hub Base URL (default local sidecar).
 */

export type {
  CommunityCardIconKind,
  CommunityCommentItem,
  CommunityHubHealth,
  CommunityInteractionKind,
  CommunityListItem,
  CommunityReportReason,
  CommunityResourceType,
  CommunityTaskType,
  FederationPeeringInfo,
} from './communityHubClient-types'

export {
  communityHubRequestCandidates,
  communityHubRequestUrl,
  isCommunityHubHealthBody,
  probeCommunityHub,
} from './communityHubClient-http'

export {
  fetchCommunityMessages,
  fetchCommunityResources,
  fetchCommunityTasks,
} from './communityHubClient-fetch'

export {
  applyInteractionToItem,
  createCommunityComment,
  createCommunityModerationReport,
  deleteCommunityComment,
  listCommunityComments,
  resolveCommentTarget,
  resolveReportTarget,
  toggleCommunityInteraction,
} from './communityHubClient-interactions'

export {
  createCommunityBoardMessage,
  createCommunityResource,
  createCommunityTask,
  fetchCommunityHubHealth,
  fetchFederationCatalogCount,
  fetchFederationPeering,
  publishCommunityTask,
} from './communityHubClient-mutate'
