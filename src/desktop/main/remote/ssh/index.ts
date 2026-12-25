// The SSH transport's facade: code outside ssh/ imports through it, and it exports only what that code uses.
export { isSafeAlias } from '../../../../shared/ssh-alias';
export { controlMasterPlan, exitControlMaster, runSsh, stopControlMaster, systemControlMasterDeps, type ControlMasterDeps, type ControlMasterPlan } from './control-master';
export { deleteRemovedKey, deleteSharedKey, derivedPublicKey, HostNotConnectedError, hostKeyFile, isSharedKeyFile, keyFolder, oldLinesOf, ownKeyEntry, removeOldLine, setUpPasswordless, sharedKeyFile, sshUser, type KeySetupDeps, type KeySetupOutcome, type OldLine, type PasswordlessReport } from './key-setup';
export { createMainAskpassServer } from './ssh-askpass';
export { createRememberedSecrets, type RememberedSecrets } from './remembered-secrets';
export { sshClientChoice, sshClientPathRefusal } from './ssh-client-setting';
export { checkSavedAddress, parseSshCommand, type SshDestination, type SshParseResult } from './ssh-command-parse';
export { configuredAliases, sshEnvironment } from './ssh-environment';
export { knownHostsRemoveCommand } from './ssh-stderr';
export { runSshStage, SshConnectError, sshVersion, startSshTransport, systemSshTransportDeps, type RememberedOption, type SshAttemptHooks } from './ssh-transport';
