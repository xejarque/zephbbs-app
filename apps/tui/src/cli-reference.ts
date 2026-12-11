/** Repeater CLI commands, from the firmware's docs/CLI_commands.md. A trailing space expects a value. */
import { t } from './i18n.ts';

export interface CliCommand {
  command: string;
  about: () => string;
}

export const CLI_COMMANDS: CliCommand[] = [
  { command: 'ver', about: () => t('Firmware version and build date') },
  { command: 'board', about: () => t('Board manufacturer name') },
  { command: 'clock', about: () => t('Show the current time (UTC)') },
  { command: 'clock sync', about: () => t('Set the clock from your Companion') },
  { command: 'advert', about: () => t('Announce the node to the whole mesh') },
  { command: 'advert.zerohop', about: () => t('Announce the node to direct neighbours only') },
  { command: 'neighbors', about: () => t('List the neighbours it hears') },
  { command: 'discover.neighbors', about: () => t('Ask nearby nodes to identify themselves') },
  { command: 'neighbor.remove ', about: () => t('Forget a neighbour (by public key)') },
  { command: 'get name', about: () => t('Node name') },
  { command: 'set name ', about: () => t('Rename the node') },
  { command: 'get radio', about: () => t('Frequency, bandwidth, SF and coding rate') },
  { command: 'set tx ', about: () => t('Transmit power in dBm') },
  { command: 'set repeat on', about: () => t('Forward packets of other nodes') },
  { command: 'password ', about: () => t('Change the admin password (max 15 characters)') },
  { command: 'powersaving', about: () => t('Show or change power saving') },
  { command: 'gps', about: () => t('GPS status') },
  { command: 'region', about: () => t('Show the region map') },
  { command: 'mc.relays', about: () => t('Which repeaters delivered the most packets') },
  { command: 'mc.hopstats', about: () => t('Packets heard by number of hops') },
  { command: 'mc.fw.stats', about: () => t('Packets dropped by the firewall') },
  { command: 'mc.bbs.stats', about: () => t('BBS users, boards and disk usage') },
  { command: 'mc.bbs.motd ', about: () => t('Change the BBS welcome message') },
  { command: 'mc.bbs.board.add ', about: () => t('Create a message board') },
  { command: 'mc.bbs.ban ', about: () => t('Ban a user from the BBS') },
  { command: 'log start', about: () => t('Start logging packets') },
  { command: 'log stop', about: () => t('Stop logging packets') },
  { command: 'clear stats', about: () => t('Reset all counters') },
  { command: 'reboot', about: () => t('Restart the node') },
];
