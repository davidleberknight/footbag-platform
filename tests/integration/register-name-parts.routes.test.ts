/**
 * A member's legal name is recorded as two parts rather than guessed from one
 * string.
 *
 * The surname is the private matching anchor every claim path gates on, so it
 * is recorded rather than inferred. These tests pin the names that a
 * last-word-of-the-full-name guess gets wrong, and the one such a guess refuses
 * outright: a member whose legal name is a single word.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import type { Test } from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3165');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;

interface NameRow {
  given_names: string | null;
  family_name: string | null;
  real_name: string;
  slug: string;
}

function readByEmail(email: string): NameRow | undefined {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare(
    'SELECT given_names, family_name, real_name, slug FROM members WHERE login_email = ?',
  ).get(email) as NameRow | undefined;
  db.close();
  return row;
}

function register(fields: Record<string, string>): Test {
  return request(createApp())
    .post('/register')
    .type('form')
    .send({ password: 'securepass123', confirmPassword: 'securepass123', bylaws_agreed: '1', ...fields });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the two parts are recorded as given', () => {
  it('keeps an ordinary two-part name in its two parts', async () => {
    const email = 'two-part@example.com';
    expect((await register({ givenNames: 'Jane', familyName: 'Footbagger', email })).status).toBe(303);
    const row = readByEmail(email)!;
    expect(row.given_names).toBe('Jane');
    expect(row.family_name).toBe('Footbagger');
    expect(row.real_name).toBe('Jane Footbagger');
  });

  // The old guess took the last word, so this member's surname would have been
  // recorded as "López" and they would never have matched their own record.
  it('keeps a two-surname family name whole', async () => {
    const email = 'double-surname@example.com';
    expect((await register({
      givenNames: 'José Reynel', familyName: 'Reynel López', email,
    })).status).toBe(303);
    const row = readByEmail(email)!;
    expect(row.family_name).toBe('Reynel López');
    expect(row.real_name).toBe('José Reynel Reynel López');
  });

  it('fixes a name typed all in capitals, in every stored form', async () => {
    const email = 'all-caps@example.com';
    expect((await register({ givenNames: 'MARY', familyName: "O'BRIEN", email })).status).toBe(303);
    const row = readByEmail(email)!;
    expect(row.given_names).toBe('Mary');
    expect(row.family_name).toBe("O'Brien");
    expect(row.real_name).toBe("Mary O'Brien");
  });

  it('keeps a family name that begins with a particle whole', async () => {
    const email = 'particle@example.com';
    expect((await register({ givenNames: 'Aaron', familyName: 'de Glanville', email })).status).toBe(303);
    const row = readByEmail(email)!;
    expect(row.family_name).toBe('de Glanville');
    expect(row.real_name).toBe('Aaron de Glanville');
  });

  it('keeps several given names whole', async () => {
    const email = 'many-given@example.com';
    expect((await register({
      givenNames: 'Maria Luisa Carmen', familyName: 'Herrera', email,
    })).status).toBe(303);
    const row = readByEmail(email)!;
    expect(row.given_names).toBe('Maria Luisa Carmen');
    expect(row.family_name).toBe('Herrera');
    expect(row.real_name).toBe('Maria Luisa Carmen Herrera');
  });

  it('keeps a hyphenated family name whole', async () => {
    const email = 'hyphen@example.com';
    expect((await register({ givenNames: 'Alex', familyName: 'Smith-Jones', email })).status).toBe(303);
    expect(readByEmail(email)!.family_name).toBe('Smith-Jones');
  });

  it('keeps an apostrophe in a family name', async () => {
    const email = 'apostrophe@example.com';
    expect((await register({ givenNames: 'Sean', familyName: "O'Brien", email })).status).toBe(303);
    expect(readByEmail(email)!.family_name).toBe("O'Brien");
  });

  // The profile URL is supplied because a name with no Latin form cannot
  // produce one, and registration says so rather than inventing an address.
  // What this case is about is the two name parts surviving as recorded.
  it('accepts a name written in a non-Latin script', async () => {
    const email = 'non-latin@example.com';
    expect((await register({
      givenNames: '世界', familyName: '你好', slug: 'ni_hao', email,
    })).status).toBe(303);
    const row = readByEmail(email)!;
    expect(row.given_names).toBe('世界');
    expect(row.family_name).toBe('你好');
  });
});

// A profile URL left blank is derived from the display name the way every slug
// and hashtag on the site is: accents fold to their base letter rather than
// vanishing. A dropped letter gives a member an address that no longer holds
// their family name, and a player tag that differs from the one a historical
// record of the same name carries, so one person would be credited two ways.
describe('the derived profile URL folds accents', () => {
  it('folds the accented letters of the name into the derived profile URL', async () => {
    const email = 'accented@example.com';
    expect((await register({ givenNames: 'Zoë', familyName: 'Müller', email })).status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('zoe_muller');
  });

  // A member is never asked to confirm a folded URL the next submit would refuse:
  // a fold onto a URL another member holds is refused at once.
  it('refuses a typed URL whose folded form is taken, without the fold notice', async () => {
    expect((await register({
      givenNames: 'Zoe', familyName: 'Takenfold', slug: 'zoe_takenfold', email: 'takenfold-a@example.com',
    })).status).toBe(303);
    const email = 'takenfold-b@example.com';
    const res = await register({ givenNames: 'Zoë', familyName: 'Takenfold', slug: 'Zoë_Takenfold', email });
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(res.text).not.toContain('class="form-notice"');
    expect(readByEmail(email)).toBeUndefined();
  });

  // The family-name check folds by the same rule as the URL. A fold of its own
  // deleted letters such as ø and ß, so the URL the rule made for the name, which
  // the registration form fills in, was refused as not containing the family name.
  // A typed URL is folded, not refused. Because it is permanent, the member sees
  // the folded value before anything is created, and the form as re-rendered,
  // with the password typed again, creates the account at that address.
  it('shows a typed URL that folding changes, then creates it when resubmitted as rendered', async () => {
    const email = 'resubmit-fold@example.com';
    const first = await register({ givenNames: 'Zoë', familyName: 'Resubmit', slug: 'Zoë-Resubmit', email });
    expect(first.status).toBe(422);
    expect(first.text).toContain('class="form-notice"');
    expect(first.text).not.toContain('form-error-banner');
    expect(readByEmail(email)).toBeUndefined();
    const offered = /name="slug"[^>]*value="([^"]*)"/.exec(first.text)?.[1]
      ?? /value="([^"]*)"[^>]*name="slug"/.exec(first.text)?.[1];
    expect(offered).toBe('zoe_resubmit');
    const second = await register({ givenNames: 'Zoë', familyName: 'Resubmit', slug: offered!, email });
    expect(second.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('zoe_resubmit');
  });

  // A letter with no a to z form is refused, never dropped: dropping it would
  // give the member an address that is not the one they typed.
  it('refuses a typed URL holding a letter with no Latin form, and creates nothing', async () => {
    const email = 'unconvertible-url@example.com';
    const res = await register({ givenNames: 'Kenji', familyName: 'Nihon', slug: 'kenji_nihon_日本', email });
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(res.text).not.toContain('class="form-notice"');
    expect(readByEmail(email)).toBeUndefined();
  });

  // The browser's own pattern check would refuse an accented URL before the
  // server could fold it, so the field carries none.
  it('offers a profile URL field the browser does not refuse for accents', async () => {
    const res = await request(createApp()).get('/register');
    expect(res.status).toBe(200);
    const field = /<input[^>]*name="slug"[^>]*>/.exec(res.text)?.[0];
    expect(field).toBeDefined();
    expect(field).not.toMatch(/\bpattern=/);
  });

  it('accepts the folded URL for a family name whose letters the rule spells out', async () => {
    const cases: [string, string, string][] = [
      ['Anna', 'Sørensen', 'anna_sorensen'],
      ['Ida', 'Straße', 'ida_strasse'],
      ['Lech', 'Wałęsa', 'lech_walesa'],
      ['Bo', 'Kjærsgaard', 'bo_kjaersgaard'],
    ];
    for (const [givenNames, familyName, slug] of cases) {
      const email = `fold-${slug}@example.com`;
      const res = await register({ givenNames, familyName, slug, email });
      expect(res.status, familyName).toBe(303);
      expect(readByEmail(email)?.slug, familyName).toBe(slug);
    }
  });
});

describe('the family name is the required half', () => {
  // The family name is the anchor every claim path matches on, so it is the
  // part that must be there. A member with a single legal name records it as
  // their family name, which is why that case is accepted rather than refused.
  it('accepts a member whose legal name is a single word', async () => {
    const email = 'mononym@example.com';
    expect((await register({ givenNames: '', familyName: 'Sukarno', email })).status).toBe(303);
    const row = readByEmail(email)!;
    expect(row.given_names).toBeNull();
    expect(row.family_name).toBe('Sukarno');
    expect(row.real_name).toBe('Sukarno');
  });

  it('refuses a registration that gives only given names', async () => {
    const res = await register({
      givenNames: 'Sukarno', familyName: '', email: 'given-only@example.com',
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('enter it as your family name');
    expect(readByEmail('given-only@example.com')).toBeUndefined();
  });

  it('refuses a registration that gives neither', async () => {
    const res = await register({ givenNames: '', familyName: '', email: 'neither@example.com' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Enter your name');
    expect(readByEmail('neither@example.com')).toBeUndefined();
  });

  it('refuses a name of a single character', async () => {
    const res = await register({ givenNames: '', familyName: 'X', email: 'onechar@example.com' });
    expect(res.status).toBe(422);
  });

  it('still refuses digits and over-long names', async () => {
    expect((await register({
      givenNames: 'Player', familyName: '123', email: 'digits@example.com',
    })).status).toBe(422);
    expect((await register({
      givenNames: 'x'.repeat(40), familyName: 'y'.repeat(40), email: 'toolong@example.com',
    })).status).toBe(422);
  });
});

describe('the two rules that key on the surname read the recorded part', () => {
  // The display name is checked against the recorded family name, so a member
  // with two surnames is held to the whole thing rather than to its last word.
  // The display name here differs from the assembled full name deliberately: an
  // identical one skips the rule entirely and would prove nothing.
  it('accepts a different display name carrying the whole two-surname family name', async () => {
    const email = 'display-double@example.com';
    const res = await register({
      givenNames: 'Boris', familyName: 'Belouin Ollivier',
      displayName: 'B Belouin Ollivier', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.family_name).toBe('Belouin Ollivier');
  });

  it('refuses a display name that keeps only the last word of a two-surname family name', async () => {
    const res = await register({
      givenNames: 'Boris', familyName: 'Belouin Ollivier',
      displayName: 'Boris Ollivier', email: 'display-partial@example.com',
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('must end with your whole family name');
  });

  // A profile URL cannot contain a space, so holding a multi-word family name
  // to the whole thing would leave the member no slug they could ever choose.
  it('accepts a chosen profile URL for a member with a two-surname family name', async () => {
    const email = 'slug-double@example.com';
    const res = await register({
      givenNames: 'Boris', familyName: 'Belouin Ollivier',
      slug: 'boris_belouin_ollivier', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('boris_belouin_ollivier');
  });

  it('accepts a chosen profile URL for a member whose family name has a particle', async () => {
    const email = 'slug-particle@example.com';
    const res = await register({
      givenNames: 'Ada', familyName: 'van der Berg',
      slug: 'ada_van_der_berg', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('ada_van_der_berg');
  });

  it('refuses a display name that drops the family name', async () => {
    const res = await register({
      givenNames: 'Nina', familyName: 'Rodriguez',
      displayName: 'Nina Different', email: 'display-wrong@example.com',
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('must end with your whole family name');
  });

  it('holds the profile URL to the recorded family name', async () => {
    const ok = await register({
      givenNames: 'Ivo', familyName: 'Novak', slug: 'ivo_novak', email: 'slug-ok@example.com',
    });
    expect(ok.status).toBe(303);
    expect(readByEmail('slug-ok@example.com')!.slug).toBe('ivo_novak');

    const bad = await register({
      givenNames: 'Ivo', familyName: 'Novak', slug: 'just_ivo', email: 'slug-bad@example.com',
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('must contain the last word of your family name');
  });

  // A member with a single legal name recorded it as their family name, so the
  // same rule applies to them with no special case behind it.
  it('holds a single-name member to that one name', async () => {
    const ok = await register({
      givenNames: '', familyName: 'Ronaldinho', slug: 'ronaldinho_x',
      email: 'mononym-slug@example.com',
    });
    expect(ok.status).toBe(303);

    const bad = await register({
      givenNames: '', familyName: 'Ronaldinho', slug: 'someone_else',
      email: 'mononym-slug2@example.com',
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('must contain the last word of your family name');
  });

  // A profile URL holds only lowercase letters, digits and underscores, so a
  // family name carrying an apostrophe or a hyphen can never appear in one
  // literally. Both sides fold to that alphabet before the comparison, or the
  // rule refuses every address these members could type.
  it('accepts a chosen profile URL carrying a family name with an apostrophe', async () => {
    const email = 'slug-apostrophe@example.com';
    const res = await register({
      givenNames: 'Fiona', familyName: "O'Brien", slug: 'fiona_obrien', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('fiona_obrien');
  });

  it('accepts an apostrophe surname spelled across the underscore', async () => {
    const email = 'slug-apostrophe-split@example.com';
    const res = await register({
      givenNames: 'Shane', familyName: "O'Brien", slug: 'shane_o_brien', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('shane_o_brien');
  });

  it('accepts a chosen profile URL carrying a hyphenated family name', async () => {
    const email = 'slug-hyphen@example.com';
    const res = await register({
      givenNames: 'Alexis', familyName: 'Smith-Jones', slug: 'alexis_smith_jones', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('alexis_smith_jones');
  });

  it('still refuses a profile URL that drops a punctuated family name', async () => {
    const res = await register({
      givenNames: 'Sean', familyName: "O'Brien", slug: 'just_sean',
      email: 'slug-apostrophe-bad@example.com',
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('must contain the last word of your family name');
    expect(readByEmail('slug-apostrophe-bad@example.com')).toBeUndefined();
  });
});

/**
 * Name lengths follow the published person-name standard: each part at most 35
 * characters, the assembled name and the display name at most 70. A limit set
 * too tight refuses real long names; one set too loose lets an oversized name
 * through to every surface that renders it.
 */
describe('name lengths follow the person-name standard', () => {
  const part = (n: number): string => 'a'.repeat(n);

  it('accepts a family name of exactly 35 characters', async () => {
    const email = 'family-35@example.com';
    const family = 'B' + part(34);
    expect((await register({ givenNames: 'Jo', familyName: family, email })).status).toBe(303);
    expect(readByEmail(email)!.family_name).toBe(family);
  });

  it('refuses a family name of 36 characters and says which part is too long', async () => {
    const email = 'family-36@example.com';
    const res = await register({ givenNames: 'Jo', familyName: 'B' + part(35), email });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Family name must be 35 characters or fewer');
    expect(readByEmail(email)).toBeUndefined();
  });

  it('accepts given names of exactly 35 characters', async () => {
    const email = 'given-35@example.com';
    const given = 'C' + part(34);
    expect((await register({ givenNames: given, familyName: 'Lee', email })).status).toBe(303);
    expect(readByEmail(email)!.given_names).toBe(given);
  });

  it('refuses given names of 36 characters and says which part is too long', async () => {
    const email = 'given-36@example.com';
    const res = await register({ givenNames: 'C' + part(35), familyName: 'Lee', email });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Given names must be 35 characters or fewer');
    expect(readByEmail(email)).toBeUndefined();
  });

  it('refuses two full-length parts whose assembled name passes 70', async () => {
    const email = 'assembled-71@example.com';
    const res = await register({ givenNames: 'C' + part(34), familyName: 'B' + part(34), email });
    expect(res.status).toBe(422);
    expect(res.text).toContain('70 characters or fewer in total');
    expect(readByEmail(email)).toBeUndefined();
  });

  it('accepts a display name of exactly 70 characters, and its generated profile URL', async () => {
    const email = 'display-70@example.com';
    const display = 'D' + part(63) + ' Smith';
    expect(display).toHaveLength(70);
    expect((await register({
      givenNames: 'Dee', familyName: 'Smith', displayName: display, email,
    })).status).toBe(303);
    expect(readByEmail(email)!.slug).toBe(`d${part(63)}_smith`);
  });

  // The default profile URL derives from the display name, so a member who
  // types that same 70-character URL must not be refused it.
  it('accepts a chosen profile URL as long as the longest display name, and refuses one longer', async () => {
    const okEmail = 'slug-70@example.com';
    const slug70 = `e${part(63)}_smith`;
    expect(slug70).toHaveLength(70);
    expect((await register({
      givenNames: 'Eve', familyName: 'Smith', slug: slug70, email: okEmail,
    })).status).toBe(303);
    expect(readByEmail(okEmail)!.slug).toBe(slug70);

    const badEmail = 'slug-71@example.com';
    const res = await register({
      givenNames: 'Eve', familyName: 'Smith', slug: `f${part(64)}_smith`, email: badEmail,
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Profile URL must be 70 characters or fewer');
    expect(readByEmail(badEmail)).toBeUndefined();
  });

  it('refuses a display name of 71 characters', async () => {
    const email = 'display-71@example.com';
    const res = await register({
      givenNames: 'Dee', familyName: 'Smith', displayName: 'D' + part(64) + ' Smith', email,
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Display name must be 70 characters or fewer');
    expect(readByEmail(email)).toBeUndefined();
  });
});

/**
 * A family name written in Han, Cyrillic, Hangul or any other non-Latin script
 * has no spelling a profile URL can carry, so the rule tying the address to the
 * name cannot apply to it. The member chooses their own address instead, and
 * registration says so rather than handing them an unreadable permanent one.
 */
describe('a family name with no Latin form', () => {
  it('accepts any well-formed profile URL the member chooses', async () => {
    const email = 'han-slug@example.com';
    const res = await register({
      givenNames: '世界', familyName: '你好', slug: 'wang_wei', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('wang_wei');
  });

  it('accepts one for a Cyrillic family name too', async () => {
    const email = 'cyrillic-slug@example.com';
    const res = await register({
      givenNames: 'Борис', familyName: 'Иванов', slug: 'boris_ivanov', email,
    });
    expect(res.status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('boris_ivanov');
  });

  it('refuses a blank profile URL and says why, rather than assigning random characters', async () => {
    const email = 'han-blank-slug@example.com';
    const res = await register({ givenNames: '世界', familyName: '你好', email });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Please choose your profile URL');
    expect(readByEmail(email)).toBeUndefined();
  });

  it('leaves the generated default alone for a Latin-named member', async () => {
    const email = 'latin-blank-slug@example.com';
    expect((await register({
      givenNames: 'Greta', familyName: 'Lindqvist', email,
    })).status).toBe(303);
    expect(readByEmail(email)!.slug).toBe('greta_lindqvist');
  });

  // The relaxation lifts the family-name rule and nothing else: a member whose
  // name cannot be checked against their address must not thereby gain an
  // address every other member is refused.
  it('still refuses a profile URL claiming a role the member does not hold', async () => {
    const email = 'han-reserved-slug@example.com';
    const res = await register({
      givenNames: '世界', familyName: '你好', slug: 'support', email,
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('reserved');
    expect(readByEmail(email)).toBeUndefined();
  });

  // Typed characters fold, so only a URL with nothing foldable left is refused.
  it('still refuses a profile URL that folds to nothing', async () => {
    const email = 'han-bad-slug@example.com';
    const res = await register({
      givenNames: '世界', familyName: '你好', slug: '!!!', email,
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(readByEmail(email)).toBeUndefined();
  });
});
