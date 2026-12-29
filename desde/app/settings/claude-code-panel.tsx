"use client"

import { SettingsSection } from "@/components/blocks"
import { ConnectSteps } from "../connect/connect-steps"

export function ClaudeCodePanel() {
  return (
    <SettingsSection frame="bare" title="Claude Code" data-testid="settings-section-claude-code">
      <ConnectSteps />
    </SettingsSection>
  )
}
