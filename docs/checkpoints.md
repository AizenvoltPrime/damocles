# Checkpoints, rewind and forking

This page covers file checkpoints, rewinding files and conversations, forking a conversation into a new panel, and rewinding to before a compaction.

## Entry points

Track file changes and rewind to any previous state, or fork the conversation into a new panel without touching the source. There are three entry points:

- the Rewind Browser (`/rewind`)
- the inline rewind button on any user message bubble (hover to reveal)
- `Escape Escape`

## Restore options

The Restore Options modal offers three actions:

- **Fork conversation**: a new panel branched at the selected message; the source is untouched.
- **Roll back files**: restore the workspace; the conversation stays linear.
- **Fork and roll back files**: both.

A design chat offers its own options instead ([Design mode](design-mode.md#rewind-and-fork)).

The "files affected" list is the **live diff** between the workspace now and the checkpoint, so files you deleted since are flagged for restore; clicking a file opens a side-by-side diff. While other checkpoint work in the folder keeps it busy for more than 30 seconds, the list shows the files each turn changed instead.

A rollback first saves your current files, and the Rewind Browser lists each saved state with **Undo rewind** to put them back. A hard restore recreates deleted files and drops ones created after.

Forked panels inherit the source's settings, hydrate history up to the fork point, and pre-fill the rewound prompt. A fork also copies the subagent and team data its conversation had at the fork point, so agent cards keep their history and an interrupted agent, including a team cancelled before the fork, can be resumed in the fork.

## How checkpoints are stored

Checkpoints are backed by one shadow git repo per folder, shared by the folder's conversations and kept entirely separate from your real repo.

A turn's first checkpoint runs in the background, so the reply streams at once; only tools that change files wait for it, up to `damocles.checkpoints.baselineWaitSeconds`, after which the tool runs and that turn is marked not rewindable.

Video, audio, archives, disk images, model weights, Git LFS files and any file over `damocles.checkpoints.maxFileSizeMB` are left out of checkpoints, and so are build and cache folders except for files your project's git tracks there. So is what Damocles could not read or check: a file another program holds locked, a file with another name while Damocles cannot yet check that name (the list of your sign-in files' names on its drive is still being built, or the drive is remote), a name that is not valid text or that git refuses, and a folder Damocles may not list. The rewind view lists what a checkpoint left out under "Not restored by this checkpoint", and a rewind never changes, deletes or restores those files.

A rewind writes back each file's content and, on Linux and macOS, whether it is executable; it does not bring back other things a file carries, such as an NTFS alternate data stream (the mark Windows puts on a downloaded file) or its times. A folder is no part of a checkpoint: a rewind removes a folder only when the files it deletes leave it empty, so an empty folder made after the checkpoint stays.

When a project folder holds files where Damocles keeps its own data or your sign-ins, checkpoints leave them out, and a rewind never restores, changes or deletes anything there: `~/.damocles` (your artifacts, designs, chats, settings and the checkpoints themselves), and every file the agent may not change or may not even read ([Control files](permissions.md#control-files)). Among them are the desktop app's user data folder of both the installed and the development build, in VS Code and on a remote host too, the crash dumps folder you name with `--crash-reporter-directory`, VS Code's secret and state stores, the folders Damocles runs its programs from, and on a remote host the server's folders and the token that signs a client in to it, also after it moves to a new socket folder. Settings, hooks and other files that only decide what the agent may do are checkpointed as usual. A line of the project's `.gitignore` that takes one of Damocles' own files back (`!/damocles`) changes none of this. A file that shares its content with one of them through a hard link (`auth.json`, a key in `~/.damocles/ssh/`) is left out wherever it sits in the project, judged as the agent's tools judge it ([Control files](permissions.md#control-files)): on Windows by every name the file has, on Linux and macOS by the files of the folders that hold your sign-ins alone, so there a hard link of a file of Damocles' own data (an artifact's `meta.json`, a chat's session file) is not found and is checkpointed as any other file. A file Damocles cannot check for another name is left out too, and the rewind view lists it. No checkpoint goes through a link in the project, such as a junction, wherever it leads ([Links in the project](#links-in-the-project)). A rewind never changes, deletes or restores any of them. Damocles reads that list, and lists the project's files, at each checkpoint and rewind; if it cannot, it takes no checkpoint and restores nothing, and says why. A project opened through a drive letter mapped or substituted onto a folder of this computer finds them as in that folder.

A project folder inside one of those folders, or below a name one of those files starts (`~/.npmrc.d/project`), takes no file checkpoints, since a checkpoint of it would capture and restore Damocles' own files. Chat worktrees and design folders, which Damocles keeps in `~/.damocles`, are checkpointed as usual. The chat works as one with no project folder, and the rewind view says checkpoints are off for this folder and why. If Damocles cannot read that list when the chat starts, checkpoints stay on, and each checkpoint and rewind reads the list again: it fails as above, or leaves such a folder out whole, so a checkpoint of it holds nothing and a rewind changes nothing there.

A background sweep (shortly after activation, then roughly daily) keeps these shadow repos small, repacking each one so per-turn snapshots delta-compress (rewind history stays fully intact) and removing the checkpoints of any conversation idle beyond `damocles.checkpoints.retentionDays` (default 30; `0` keeps history forever).

When you locate a moved project folder, its checkpoints stay where they are: the new folder keeps writing to the moved folder's shadow repo, so a rewind to a turn from before the move restores files into the new folder. Locating into a project you already have keeps that project's own repo for new turns, and the moved chats' earlier turns still rewind from theirs. A folder you later create at the old path gets a shadow repo of its own, apart from the moved project's.

A chat with no project folder (no folder open in VS Code, no project loaded on the desktop) runs in your home folder and takes no file checkpoints: each prompt still rewinds and forks the conversation, and the rewind view says why its file options are off.

A project folder that is your home folder, contains it, or is the root of a drive takes no file checkpoints either, since a checkpoint of it would copy your whole profile or disk. On a remote host, "your home folder" is your home folder on that host. A drive letter made with `subst` or mapped to a network folder counts as the folder it points at, so the root of a letter substituted onto a project folder keeps its checkpoints. The folder where a whole disk is mounted counts as a drive root: on Linux and WSL a mount point of a whole file system (such as `/mnt/c`), and on macOS a volume under `/Volumes`. A project bind-mounted into a dev container keeps its checkpoints. The chat works as one with no project folder: each prompt rewinds and forks the conversation, the rewind view says checkpoints are off for this folder and why, and Roll back files and Undo rewind are not offered. Checkpoints such a folder already has from before are not offered either; they are removed with the usual cleanup.

### Links in the project

Git for Windows copies and deletes through a junction as through a folder, so git is never left to find a checkpoint's files itself. Damocles lists them, in the same background process that lists files for Grep and Quick Open: the project's `.gitignore` files and the checkpoint's own excludes (`node_modules/` among them) decide as git decides, a folder holding a git repository is a repository of its own and is not entered (one holding an empty or broken `.git` folder is not, as git takes it), Damocles' own files are neither listed nor entered, and no symbolic link is ever entered, nor on Windows a junction or mounted volume, wherever it leads (on Linux and macOS a mounted volume or bind mount is an ordinary folder, as git takes it). Git then takes only that list, together with the files your project's git tracks that the excludes leave out, but those inside a repository of its own: each file new or changed since the last checkpoint is given to it by name, and a file of an earlier checkpoint that the list no longer holds is recorded as deleted. On Linux and macOS a symbolic link is kept as a link, as git keeps it; on Windows no link is kept, even one your project's git tracks. Just before git reads the list, Damocles checks the folders on the way to each file again, each folder once, and leaves out anything a link or junction now stands in front of; once git has read them it checks again, and drops what it took through a link that appeared meanwhile.

A rewind takes the files git would write or delete from git itself: every file of the checkpoint it restores, and every file of the current state that checkpoint lacks. Just before git writes, Damocles checks the folders on the way to each of them, each folder once; where a link or junction stands on the way to a file, or a folder Damocles cannot read, the rewind leaves that file as it is, restores the rest, and says which link it left. Git writes and deletes exactly those files, and nothing else: a file that no checkpoint took, such as one behind a link, a hard link of a sign-in file or a file in an ignored folder, is never deleted. A rewind that would put a file where a repository nested in your project now stands, or where a folder above one stands, changes nothing and says so, since git would delete that repository, uncommitted work included, to make room; so does one that would put a file where a folder stands that holds anything no checkpoint took, such as a `.git` folder or link that holds no repository, or a socket. A file the rewind should delete that another program holds open stays, and the rewind names it. A rename that changed only a name's case is rewound as a rename, on Windows and macOS too, where both names open the same file; where the folder keeps them apart (a case-sensitive folder, or a letter such as the Kelvin sign `K` that NTFS keeps apart from `k`), a file at the other name is a file of its own and a rewind never overwrites it. If a rewind fails partway, Damocles puts back only the files it had already written, never one changed meanwhile by another program, and names any file it left.

Listing a project costs about what git's own pass over it costs, whatever an ignored folder holds: a pnpm project's thousands of links in `node_modules` are never entered. Measured on NTFS with 2,000 files and a pnpm `node_modules` of 9,000 junctions, the listing took 0.2 s and a checkpoint of the unchanged project 1.0 to 1.4 s; with 50,000 files, 1.1 s and 1.4 s ([perf](perf.md#the-listing-a-checkpoint-takes)). A folder that cannot be listed is left out, as git leaves it, and the checkpoints keep what they held below it: a rewind neither writes nor deletes anything there.

## Rewind to before compaction

After a conversation is compacted, you can recover the full pre-compaction context. The compaction boundary card carries a **Rewind to before compaction** action, and compaction points also appear in the Rewind Browser (`/rewind`) alongside prompt anchors.

Because Damocles captures a workspace snapshot at each compaction, a compaction point is a **full rewind anchor**: selecting one (from either entry point) opens the Restore Options modal with file counts and per-file diffs, so you can roll workspace files back to the at-compaction state, fork the complete un-summarized conversation into a new panel, or do both. The picker marks these anchors with a file-count badge. Older sessions with no captured snapshot keep the conversation-only fork (source untouched).

This works for manual (`/compact`) and automatic compaction, on live and resumed sessions. A confirmation notes that turns taken after the compaction aren't carried over and that the restored (large) context may re-trigger auto-compaction.
