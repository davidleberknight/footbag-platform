/**
 * The "when and where the club kicks" fields, shared by the three forms that
 * carry them: creating a club, a co-leader's edit and an administrator's
 * correction. Each day is a box with its own name, because an upload form
 * keeps only the last of several values sent under one name.
 */
import { formOptionalText } from './parseFormBody';
import { KICK_DAYS, timeZoneOptions } from './placeTime';

/** When and where a club kicks as submitted or stored; blank where not given. */
export interface KickTimesInput {
  /** The chosen days in week order, as 'mon,thu'. */
  days: string;
  time: string;
  place: string;
  timeZone: string;
}

export const NO_KICK_TIMES: KickTimesInput = { days: '', time: '', place: '', timeZone: '' };

/** The fields a form's schema spreads in. */
export const kickTimesFields = {
  kick_mon: formOptionalText('Monday'),
  kick_tue: formOptionalText('Tuesday'),
  kick_wed: formOptionalText('Wednesday'),
  kick_thu: formOptionalText('Thursday'),
  kick_fri: formOptionalText('Friday'),
  kick_sat: formOptionalText('Saturday'),
  kick_sun: formOptionalText('Sunday'),
  kick_time: formOptionalText('Kicking time'),
  kick_place: formOptionalText('Kicking place'),
  time_zone: formOptionalText('Time zone'),
};

/**
 * What the form sent, or undefined where it carried none of these fields. The
 * time field is always sent, even blank, so it tells a form whose days were all
 * unticked from one that never had them.
 */
export function kickTimesFrom(fields: Partial<Record<string, string>>): KickTimesInput | undefined {
  if (fields['kick_time'] === undefined) return undefined;
  return {
    days: KICK_DAYS.filter((d) => fields[`kick_${d.value}`] === '1').map((d) => d.value).join(','),
    time: fields['kick_time'],
    place: fields['kick_place'] ?? '',
    timeZone: fields['time_zone'] ?? '',
  };
}

/** The same fields under their form names, for a confirm page to carry unchanged. */
export function kickTimesHiddenFields(input: KickTimesInput): Array<{ name: string; value: string }> {
  return [
    ...input.days.split(',').filter((d) => d !== '').map((d) => ({ name: `kick_${d}`, value: '1' })),
    { name: 'kick_time', value: input.time },
    { name: 'kick_place', value: input.place },
    { name: 'time_zone', value: input.timeZone },
  ];
}

export interface KickTimesFormView {
  days: Array<{ name: string; label: string; isChecked: boolean }>;
  time: string;
  place: string;
  timeZoneOptions: Array<{ value: string; label: string; selected: boolean }>;
}

export function kickTimesFormView(input: KickTimesInput): KickTimesFormView {
  const chosen = new Set(input.days.split(','));
  return {
    days: KICK_DAYS.map((d) => ({ name: `kick_${d.value}`, label: d.label, isChecked: chosen.has(d.value) })),
    time: input.time,
    place: input.place,
    timeZoneOptions: timeZoneOptions(input.timeZone),
  };
}
