/**
 * Write-time cleaning of human-typed text. Each case names what a reader of
 * stored text would see if the step it covers broke: markup or control
 * characters surviving into a page, look-alike spellings comparing unequal,
 * paragraphs flattened, or real content in another script being mangled.
 */
import { describe, it, expect } from 'vitest';
import {
  cleanUserText,
  optionalReason,
  sanitizeUserText,
  INVALID_TEXT_ENCODING_MESSAGE,
  type TextShape,
} from '../../src/lib/textSanitizer';
import { ValidationError } from '../../src/services/serviceErrors';

function clean(raw: string, shape: TextShape = 'single_line'): string {
  const result = sanitizeUserText(raw, shape);
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result.text;
}

describe('sanitizeUserText: encoding', () => {
  it('refuses a lone surrogate and the replacement character left by invalid bytes', () => {
    expect(sanitizeUserText('abc\uD800def', 'single_line')).toEqual({ status: 'invalid_encoding' });
    expect(sanitizeUserText('abc\uDC00', 'multi_line')).toEqual({ status: 'invalid_encoding' });
    expect(sanitizeUserText('caf�', 'notation')).toEqual({ status: 'invalid_encoding' });
  });

  it('cleanUserText refuses damaged input as an error on the named field', () => {
    let caught: unknown;
    try {
      cleanUserText('bad�', 'multi_line', 'bio');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as ValidationError).fieldErrors).toEqual({ bio: INVALID_TEXT_ENCODING_MESSAGE });
    expect(cleanUserText(' <b>ok</b> ', 'single_line', 'bio')).toBe('ok');
  });

  it('keeps a valid surrogate pair (emoji) and text in other scripts', () => {
    expect(clean('Footbag 😀 Москва 東京 القاهرة')).toBe('Footbag 😀 Москва 東京 القاهرة');
  });

  it('composes to NFC so a decomposed spelling equals the composed one', () => {
    expect(clean('José')).toBe('José');
  });
});

describe('optionalReason', () => {
  // Defect: an empty or markup-only reason is stored as a blank string, so the
  // audit log and the email show a reason heading with nothing under it.
  it('is null when nothing readable was written, and the cleaned text otherwise', () => {
    for (const nothing of [undefined, null, '', '  \n ', '<p></p>']) {
      expect(optionalReason(nothing, 500), String(nothing)).toBeNull();
    }
    expect(optionalReason('  <b>Typo</b>  fixed ', 500)).toBe('Typo fixed');
  });

  // Defect: making a reason optional also drops its limit, or refuses a reason
  // of exactly the permitted length.
  it('accepts a reason at its limit and refuses one character more', () => {
    expect(optionalReason('x'.repeat(500), 500)).toHaveLength(500);
    expect(() => optionalReason('x'.repeat(501), 500)).toThrow(ValidationError);
  });
});

describe('sanitizeUserText: HTML', () => {
  it('removes tags, including a script element and a comment', () => {
    expect(clean('<b>Bold</b> move')).toBe('Bold move');
    expect(clean('Hi<script>alert(1)</script>there')).toBe('Hialert(1)there');
    expect(clean('a<!-- hidden -->b')).toBe('ab');
    expect(clean('x<img src=x onerror=alert(1)>y')).toBe('xy');
  });

  it('removes a tag rebuilt from the halves of another', () => {
    expect(clean('<scr<b>ipt>bad')).toBe('bad');
  });

  it('keeps a lone angle bracket that is not a tag', () => {
    expect(clean('3 < 5 and 7 > 2')).toBe('3 < 5 and 7 > 2');
    expect(clean('CLIP > OP IN > TOE', 'multi_line')).toBe('CLIP > OP IN > TOE');
  });

  it('removes entities without decoding them, and keeps a bare ampersand', () => {
    expect(clean('&lt;script&gt;x')).toBe('scriptx');
    expect(clean('a&#60;b&#x3C;c&nbsp;d')).toBe('abcd');
    expect(clean('DLO & Eggbeater')).toBe('DLO & Eggbeater');
  });

  it('leaves notation brackets alone', () => {
    expect(clean('<DEX> [SPIN] > CLIP', 'notation')).toBe('<DEX> [SPIN] > CLIP');
  });
});

describe('sanitizeUserText: control characters and whitespace', () => {
  it('removes C0, DEL and C1 controls', () => {
    expect(clean('a\u0000b\u0007c\u007Fd\u0085e\u009Ff')).toBe('abcdef');
    expect(clean('a\u0000b\u0085c', 'multi_line')).toBe('abc');
  });

  // Defect: text that displays backwards is stored, so a reader sees words the
  // writer never typed in that order.
  it('removes the characters that reverse how text reads, in every shape', () => {
    const reversing = ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069'];
    for (const shape of ['single_line', 'multi_line', 'notation', 'markdown'] as TextShape[]) {
      for (const ch of reversing) {
        const name = `${shape} U+${ch.codePointAt(0)!.toString(16)}`;
        expect(clean(`pay${ch}back`, shape), name).toBe('payback');
      }
    }
  });

  // Defect: an emoji family falls apart, or Persian and mixed-direction text
  // is mangled, because the cleaner also drops the joiners they are built with.
  it('keeps joiners and direction marks, which emoji and some scripts need', () => {
    const text = 'a\u200Cb\u200Dc\u200Ed\u200Fe';
    for (const shape of ['single_line', 'multi_line', 'notation', 'markdown'] as TextShape[]) {
      expect(clean(text, shape), shape).toBe(text);
    }
  });

  // Defect: a hidden character splits a tag or an entity so the HTML step does
  // not recognise it, and dropping that character afterwards stores the tag.
  it('removes a tag or entity that a hidden character was splitting', () => {
    for (const ch of ['\u0001', '\u0000', '\u007F', '\u0085', '\u202E', '\u2066']) {
      const name = `U+${ch.codePointAt(0)!.toString(16)}`;
      for (const shape of ['single_line', 'multi_line'] as TextShape[]) {
        expect(clean(`a <scr${ch}ipt>x</scr${ch}ipt> &l${ch}t;b`, shape), `${shape} ${name}`).toBe('a x b');
      }
    }
  });

  // Defect: words run together because a tab or line break in a one-line field
  // is deleted with the other control characters instead of becoming a space.
  it('turns a lone tab or line break in a single-line field into a space', () => {
    for (const gap of ['\t', '\n', '\r', '\r\n']) {
      expect(clean(`Big${gap}Add`), JSON.stringify(gap)).toBe('Big Add');
    }
  });

  it('turns any whitespace run in a single-line field into one space', () => {
    expect(clean('  Big\t\tAdd \n Posse  ')).toBe('Big Add Posse');
  });

  it('keeps a paragraph break in a multi-line field but caps blank lines at one', () => {
    expect(clean('First para.\n\nSecond para.', 'multi_line')).toBe('First para.\n\nSecond para.');
    expect(clean('One\n\n\n\nTwo', 'multi_line')).toBe('One\n\nTwo');
    expect(clean('Line one\nLine two', 'multi_line')).toBe('Line one\nLine two');
  });

  it('collapses spaces and tabs within a line and trims line ends', () => {
    expect(clean('a  \t b   \n   c  ', 'multi_line')).toBe('a b\nc');
  });

  it('normalises CRLF and a lone CR to a newline', () => {
    expect(clean('a\r\nb\rc', 'multi_line')).toBe('a\nb\nc');
  });

  it('reduces markup-only input to empty, so a required check rejects it', () => {
    expect(clean('<p></p>  <br/>')).toBe('');
  });

  it('is stable when applied twice', () => {
    const shapes: TextShape[] = ['single_line', 'multi_line', 'notation', 'markdown'];
    const input = ' <i>Mixed</i>\r\n\r\n\r\n  text &amp; more\u0085 ';
    for (const shape of shapes) {
      const once = clean(input, shape);
      expect(clean(once, shape), shape).toBe(once);
    }
  });

  // Defect: saving a page again without touching it changes the stored text,
  // because the first cleaning left behind something the second one removes.
  it('is stable when text with hidden characters is cleaned twice', () => {
    const inputs = [
      'a <scr\u0001ipt>x</scr\u0001ipt> &l\u0001t; b',
      '\u202E <b\u2066> x \u0085\u202C\n\n\u0001\n\n\u2069 y ',
      'one\u0001\r\n\u202E\r\n \u0085\r\ntwo\t\u0000',
      '\u202E  - item\n\u0001\tcode',
      'e\u0001\u0301 and e\u202E\u0301',
      '\r\u0001\n',
      'a\r\u0001\nb',
      'e<b>\u0301',
      '<scr&amp;ipt> &l&amp;t;',
    ];
    for (const shape of ['single_line', 'multi_line', 'notation', 'markdown'] as TextShape[]) {
      for (const input of inputs) {
        const once = clean(input, shape);
        expect(clean(once, shape), `${shape} ${JSON.stringify(input)}`).toBe(once);
      }
    }
  });
});

describe('sanitizeUserText: pasted Markdown', () => {
  // Defect: a pasted nested list or indented code block is flattened, so the
  // news page shows a single-level list or loses the code block.
  it('keeps each line\'s leading indentation', () => {
    const pasted = '- Kicks\n  - Toe\n  - Inside\n\n    code line\n\tTabbed';
    expect(clean(pasted, 'markdown')).toBe(pasted);
  });

  // Defect: tag-shaped text the writer typed (a code sample, a comparison)
  // silently disappears from the stored post, which the renderer would have
  // shown as typed.
  it('keeps tag-shaped text and entities as typed', () => {
    expect(clean('Use `<div>` &amp; <b>bold</b>', 'markdown')).toBe('Use `<div>` &amp; <b>bold</b>');
  });

  // Defect: control characters or stacks of blank lines survive into the
  // stored body, or trailing space pads every line.
  it('drops control characters, trims line ends and caps blank lines at one', () => {
    expect(clean('a\u0007b  \n\n\n\n  c   d  \n', 'markdown')).toBe('ab\n\n  c d');
    expect(clean('x\n   \ny', 'markdown')).toBe('x\n\ny');
  });

  // Defect: a body of only blank lines is stored as non-empty, so a required
  // body check lets an empty post through.
  it('reduces whitespace-only input to empty', () => {
    expect(clean(' \n\t\n  ', 'markdown')).toBe('');
  });
});
