import type { Component } from 'vue';
import { CircleDot, CircleStop, GitMerge, GitPullRequestCreate, MessageSquare, RotateCcw, ScrollText, Workflow } from 'lucide-vue-next';
import {
  TOOL_FORGE_COMMENT, TOOL_FORGE_ISSUE, TOOL_FORGE_ISSUES, TOOL_FORGE_JOB_ACTION, TOOL_FORGE_JOB_LOG, TOOL_FORGE_JOBS,
  TOOL_FORGE_OPEN_MERGE_REQUEST, TOOL_FORGE_PIPELINES,
} from '@shared/tool-names';

/** A forge tool's icon, the same on its running call and its finished card; `action` is ForgeJobAction's. */
export function forgeToolIcon(name: string, action: unknown): Component {
  switch (name) {
    case TOOL_FORGE_ISSUE:
    case TOOL_FORGE_ISSUES:
      return CircleDot;
    case TOOL_FORGE_COMMENT:
      return MessageSquare;
    case TOOL_FORGE_OPEN_MERGE_REQUEST:
      return GitPullRequestCreate;
    case TOOL_FORGE_PIPELINES:
    case TOOL_FORGE_JOBS:
      return Workflow;
    case TOOL_FORGE_JOB_LOG:
      return ScrollText;
    case TOOL_FORGE_JOB_ACTION:
      return action === 'cancel' ? CircleStop : RotateCcw;
    default:
      return GitMerge;
  }
}
