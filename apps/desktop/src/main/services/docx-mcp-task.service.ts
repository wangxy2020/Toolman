export {
  DOCX_MCP_BATCH_TOOL_NAME,
  DocxMcpNotReadyError,
  type DocxWorkingCopy,
  requestsDocxParagraphRewrite,
  isDocxThoroughEditRequest,
} from './docx-mcp-task/constants'
export {
  assertDocxMcpReady,
  filterDocxMcpToolDefinitions,
  resolveDocxMcpShortToolName,
  isDocxMcpToolName,
  isDocxMcpEditToolName,
  buildDocxMcpBatchApprovalArgs,
  buildDocxMcpApprovalScopeKey,
  findDocxMcpToolName,
} from './docx-mcp-task/tools'
export {
  shouldContinueDocxEditing,
} from './docx-mcp-task/editing'
export {
  prepareDocxWorkingCopies,
  bootstrapDocxMcpRead,
} from './docx-mcp-task/working-copies'
