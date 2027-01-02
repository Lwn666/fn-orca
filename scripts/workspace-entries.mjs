// Reviewed 1.4.327 startup views, shared by the packer and the offline link check.
// Only follow static imports; do not eagerly include every lazy editor, worker or locale.
export const views = [
  'App-Bhbx3OQ9', 'VirtualizedWorktreeViewport-DSWiRECi', 'NewWorkspaceComposerModal-C2zyMhA1',
  'SidebarBotsSectionContent-CVuIqpZc', 'WorktreeJumpPalette-DXPofiOM', 'StatusBar-2ZFJKTiO',
  'app-lifetime-ipc-bridge-C2cZCXwN', 'SshStatusSegment-ClNvFYk6', 'useGitStatusPolling-C9THCcAA',
  'AppShellDeferredServices-jrI6bnLJ', 'WorktreeList-wuOQWh3L', 'SidebarAgentsList-C2Z-22zQ',
  'RightSidebar-BXOjg17c',
  // Also requested on ordinary paired reloads. Deliberately exclude the
  // one-time FeatureTipsModal graph (~1 MB even after the relocation filter).
  'NativeChatVisualGuestThemePublisher-DEeekHHC', 'StructuredAgentSessionStatusBridge-Dvy79b-R',
  'StructuredAgentSessionAttentionBridge-BqXSoxEH', 'SidebarTaskNavButton-Cul1OOB9',
  'SetupScriptPromptCard-BAobTXQz', 'SkillFreshnessNudge-BPS5p2MZ', 'jira-async-actions-BDigtO39',
  'PortsStatusSegment-5Ev1Z04q', 'mcp-server-change-toast-DQPykiRt', 'SetupGuideTelemetryObserver-B0Z1C8u_',
  'reconcile-hydrated-workspace-tab-models-D9-luhNF', 'Landing-CSoEz_d-',
  'browser-async-actions-u8KReJas', 'WorkspacePortScanner-B_ZITduP',
];
