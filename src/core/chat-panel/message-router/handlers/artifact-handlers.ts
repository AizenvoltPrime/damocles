import type { HandlerDependencies, HandlerRegistry } from "../types";
import { isArtifactId } from "../../../../shared/types/artifacts";
import { errorTextOf, l } from "../../../l10n";
import { log } from "../../../logger";
import { artifactChats } from "../../artifact-chats";
import { publishArtifactList } from "../../artifact-list-publisher";
import { artifactAttachNotice } from "../../terminal-attachment-manager";

/**
 * An artifact card's thumbnail and Open button, the gallery, the `@` picker and attachments: only artifacts this chat may open,
 * each answer to the asking view only but the listing, which goes to every view of the chat through its one publisher. A chat
 * that writes no artifacts (the setting off included) lists none.
 */
export function createArtifactHandlers(deps: HandlerDependencies): HandlerRegistry {
  const { postMessage } = deps;
  const chats = artifactChats(deps.storageManager);
  return {
    requestArtifactThumbnail: async (msg, ctx) => {
      if (msg.type !== "requestArtifactThumbnail" || !isArtifactId(msg.artifactId)) return;
      try {
        const dataUrl = await ctx.session.artifacts.thumbnail(msg.artifactId);
        postMessage(ctx.reply, { type: "artifactThumbnail", artifactId: msg.artifactId, ...(dataUrl !== undefined ? { dataUrl } : {}) });
      } catch (err) {
        log("[ArtifactHandlers] reading the thumbnail of artifact %s failed: %O", msg.artifactId, err);
        postMessage(ctx.reply, { type: "artifactThumbnail", artifactId: msg.artifactId });
      }
    },

    requestArtifactList: async (msg, ctx) => {
      if (msg.type !== "requestArtifactList") return;
      await publishArtifactList(ctx.host, () => ctx.session.artifacts.list(chats), postMessage);
    },

    attachArtifact: async (msg, ctx) => {
      if (msg.type !== "attachArtifact" || !isArtifactId(msg.artifactId)) return;
      const attachment = await ctx.session.artifacts.attachment(msg.artifactId);
      if (!attachment) {
        postMessage(ctx.reply, { type: "notification", message: l("This chat cannot open that artifact."), notificationType: "warning" });
        return;
      }
      const notice = artifactAttachNotice(ctx.terminalAttachments.addArtifact(attachment, false), attachment.title);
      if (notice) postMessage(ctx.reply, { type: "notification", message: notice, notificationType: "info" });
    },

    deleteArtifact: async (msg, ctx) => {
      if (msg.type !== "deleteArtifact" || !isArtifactId(msg.artifactId)) return;
      try {
        const result = await ctx.session.artifacts.delete(msg.artifactId);
        if (result === "refused") postMessage(ctx.reply, { type: "notification", message: l("The artifact was not deleted: this chat cannot open it, or its folder holds a link."), notificationType: "warning" });
      } catch (err) {
        log("[ArtifactHandlers] deleting artifact %s failed: %O", msg.artifactId, err);
        postMessage(ctx.reply, { type: "notification", message: l("Could not delete the artifact: {0}", errorTextOf(err)), notificationType: "error" });
        // a delete that failed partway announced no change, though it may have removed the page
        await publishArtifactList(ctx.host, () => ctx.session.artifacts.list(chats), postMessage);
      }
    },

    openArtifactGallery: async (msg, ctx) => {
      if (msg.type !== "openArtifactGallery") return;
      const host = deps.platform.artifactPages;
      if (!host || !ctx.session.artifacts.enabled()) return;
      try {
        await host.openGallery(ctx.panelId);
        postMessage(ctx.reply, { type: "artifactGalleryOpened" });
      } catch (err) {
        log("[ArtifactHandlers] opening the gallery of panel %s failed: %O", ctx.panelId, err);
        postMessage(ctx.reply, { type: "notification", message: l("Could not open the gallery: {0}", errorTextOf(err)), notificationType: "error" });
      }
    },

    openArtifactTab: async (msg, ctx) => {
      if (msg.type !== "openArtifactTab" || !isArtifactId(msg.artifactId)) return;
      try {
        const refused = await ctx.session.artifacts.openTab(msg.artifactId);
        if (refused) postMessage(ctx.reply, { type: "notification", message: refused, notificationType: "warning" });
      } catch (err) {
        log("[ArtifactHandlers] opening the tab of artifact %s failed: %O", msg.artifactId, err);
        postMessage(ctx.reply, { type: "notification", message: l("Could not open the artifact: {0}", errorTextOf(err)), notificationType: "error" });
      }
    },
  };
}
