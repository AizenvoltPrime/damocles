import { toast } from "vue-sonner";
import type { HandlerRegistry } from "../types";
import { i18n } from "@/i18n";
import { storeArtifactThumbnail } from "@/utils/artifact-thumbnails";
import { useArtifactsStore } from "@/stores/useArtifactsStore";
import { buildMessage, type useStreamingStore } from "@/stores/useStreamingStore";
import type { ChatMessage } from "@shared/types/session";

// A replayed row joins the replay's batch, so a history of many notices renders in one pass.
function addEntryRow(store: ReturnType<typeof useStreamingStore>, entryId: string, replayed: boolean | undefined, row: Pick<ChatMessage, "artifactCheck" | "artifactAccess">): void {
  if (store.hasMessage(entryId)) return;
  const message = { sdkMessageId: entryId, role: "assistant" as const, content: "", timestamp: Date.now(), ...row };
  if (replayed) store.queueReplayMessage(buildMessage({ ...message, isReplay: true }));
  else store.addMessage(message);
}

export function createArtifactHandlers(): Partial<HandlerRegistry> {
  return {
    artifactThumbnail: (msg) => {
      storeArtifactThumbnail(msg.artifactId, msg.dataUrl);
    },

    artifactList: (msg) => {
      useArtifactsStore().setList(msg.list);
    },

    // A replay after the live post carries the same entry, so the entry id keeps the notice to one row.
    artifactCheck: (msg, ctx) => {
      addEntryRow(ctx.stores.streamingStore, msg.entryId, msg.replayed, { artifactCheck: msg.note });
    },

    // A replay after the live post carries the same entry, so the entry id keeps the note to one row.
    artifactAccess: (msg, ctx) => {
      addEntryRow(ctx.stores.streamingStore, msg.entryId, msg.replayed, { artifactAccess: msg.note });
    },

    artifactGalleryOpened: () => {
      const project = useArtifactsStore().list?.projectName;
      if (project !== undefined) toast.info(i18n.global.t("artifacts.gallery.openedInEditor", { project }));
    },
  };
}
