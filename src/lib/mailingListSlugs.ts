/**
 * The seeded Active Player reminder list. Its reminders are on for every member
 * until they turn them off, so a member holding no subscription row on it is
 * receiving them; on every other list no row means not subscribed. The job that
 * sends the reminders and the member's own preferences screen both read it here,
 * so they cannot disagree about which list that is.
 */
export const ACTIVE_PLAYER_REMINDERS_LIST_SLUG = 'active-player-reminders';
