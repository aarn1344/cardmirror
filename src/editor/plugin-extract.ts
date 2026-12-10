// src/editor/plugin-extract.ts
/**
 * Plugin extraction - the core-owned, opinionated "what leaves the doc"
 * step of send-to-flow. By default emits typed heading-like items only:
 * card bodies and loose paragraphs do not emit. A plugin that flows whole
 * cards opts in with `{ bodies: true }` (card bodies, never loose
 * paragraphs) and `{ rich: true }` (formatting runs per item).
 * Undertags always emit; the plugin decides what to do with them.
 */
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import {
  collectHeadings,
  computeHeadingRange,
  collectCiteText,
  TYPE_TO_LEVEL,
  type HeadingEntry,
} from './headings.js';
import { createDescriptorBuilder } from './learn-anchor.js';
import { mintSourceToken } from './plugin-source-token.js';
import type {
  ExtractResult,
  ExtractError,
  ExtractedItem,
  ExtractedKind,
  ExtractedRun,
  ExtractOptions,
} from './plugin-api.js';

export function extractSelection(
  view: EditorView,
  ident: { docId: string; docTitle: string },
  opts: ExtractOptions = {},
): ExtractResult | ExtractError {
  const { doc } = view.state;
  const sel = view.state.selection;
  let from: number;
  let to: number;
  if (sel.empty) {
    const range = enclosingSectionRange(doc, sel.from);
    if (!range) return { ok: false, error: 'no-heading-at-cursor' };
    from = range.from;
    to = range.to;
  } else {
    from = sel.from;
    to = sel.to;
  }
  const items = collectItems(doc, from, to, ident, opts);
  if (items.length === 0) return { ok: false, error: 'empty-selection' };
  return { ok: true, docId: ident.docId, docTitle: ident.docTitle, items };
}

/** The section of the nearest heading whose range contains `pos` -
 *  walking outward: a tag whose card ended before `pos` is skipped in
 *  favor of the enclosing block/hat/pocket. Null above all headings. */
function enclosingSectionRange(
  doc: PMNode,
  pos: number,
): { from: number; to: number } | null {
  const headings = collectHeadings(doc, { skipCite: true });
  let idx = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i]!.pos <= pos) idx = i;
    else break;
  }
  for (let i = idx; i >= 0; i--) {
    const r = computeHeadingRange(doc, headings[i]!);
    if (r && pos >= r.from && pos <= r.to) return r;
  }
  return null;
}

/** The governing heading id at `pos` - for selections that start
 *  mid-card (undertag selected without its tag). */
function governingHeadingId(doc: PMNode, pos: number): string | null {
  const headings = collectHeadings(doc, { skipCite: true });
  let best: HeadingEntry | null = null;
  for (const h of headings) {
    if (h.pos <= pos) best = h;
    else break;
  }
  return best?.id ?? null;
}

function collectItems(
  doc: PMNode,
  from: number,
  to: number,
  ident: { docId: string; docTitle: string },
  opts: ExtractOptions,
): ExtractedItem[] {
  const items: ExtractedItem[] = [];
  let lastHeadingId = governingHeadingId(doc, from);
  const buildDescriptor = createDescriptorBuilder(doc); // flatten once, not per item
  doc.nodesBetween(from, to, (node, pos) => {
    // Live-view / linked-copy containers hold DERIVED, id-less mirror content
    // (a duplicate of a section that lives elsewhere in this doc, or in
    // another file). Emitting it would double up items with wrong
    // attribution, so skip the whole subtree - same guard collectHeadings
    // uses for self_ref.
    if (node.type.name === 'self_ref' || node.type.name === 'transclusion_ref') return false;
    // Emission is per-TEXTBLOCK: a selection that merely grazes a block
    // still emits that block's full text. Deliberate — the emitted text
    // doubles as the jump anchor's quote, and a partial-line quote would
    // fail to re-resolve after ordinary edits.
    if (!node.isTextblock) return true; // descend into card / analytic_unit / etc.
    const type = node.type.name;
    let kind: ExtractedKind | null = null;
    let text = '';
    // Whether `text` is the node's whole text, which is when its runs
    // can be read straight off the node. The short cite is not.
    let whole = true;
    if (type in TYPE_TO_LEVEL) {
      kind = type as ExtractedKind;
      text = node.textContent;
      const id = node.attrs['id'];
      lastHeadingId = typeof id === 'string' && id ? id : lastHeadingId;
    } else if (type === 'undertag') {
      kind = 'undertag';
      text = node.textContent;
    } else if (type === 'cite_paragraph') {
      kind = 'cite';
      if (opts.bodies) {
        text = node.textContent;
      } else {
        text = collectCiteText(node);
        whole = false;
      }
    } else if (type === 'card_body' && opts.bodies) {
      kind = 'body';
      text = node.textContent;
    }
    if (!kind) return false; // card_body (unless opted in) / paragraph
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return false;
    const runs = opts.rich && whole ? textblockRuns(node) : undefined;
    const contentFrom = pos + 1;
    const contentTo = pos + node.nodeSize - 1;
    const anchor = contentTo > contentFrom ? buildDescriptor(contentFrom, contentTo) : null;
    items.push({
      kind,
      text: clean,
      source: mintSourceToken({
        docId: ident.docId,
        docTitle: ident.docTitle,
        headingId: lastHeadingId,
        anchor,
      }),
      ...(runs ? { runs } : {}),
    });
    return false;
  });
  return items;
}

/** How one text node looks, as run flags. */
function lookOf(node: PMNode): Omit<ExtractedRun, 't'> {
  const look: Omit<ExtractedRun, 't'> = {};
  let bold = false;
  let boldOff = false;
  for (const mark of node.marks) {
    switch (mark.type.name) {
      case 'highlight': {
        const color = mark.attrs['color'];
        if (typeof color === 'string' && color && color !== 'none') look.hl = color;
        break;
      }
      case 'underline_mark':
      case 'underline_direct':
        look.u = true;
        break;
      case 'emphasis_mark':
        look.e = true;
        break;
      case 'cite_mark':
      case 'bold':
        bold = true;
        break;
      case 'bold_off':
        boldOff = true;
        break;
      case 'italic':
        look.i = true;
        break;
    }
  }
  if (bold && !boldOff) look.b = true;
  return look;
}

function sameLook(a: Omit<ExtractedRun, 't'>, b: Omit<ExtractedRun, 't'>): boolean {
  return a.hl === b.hl && a.u === b.u && a.b === b.b && a.e === b.e && a.i === b.i;
}

/**
 * A textblock's text as formatted runs, with whitespace collapsed and
 * trimmed exactly as the item's `text` is, so the runs' `t` fields
 * concatenate to that text. Undefined when nothing in it is formatted:
 * a plain item carries no runs.
 */
export function textblockRuns(node: PMNode): ExtractedRun[] | undefined {
  const runs: ExtractedRun[] = [];
  // Collapse whitespace across run boundaries: a space is written only
  // once, and only before the next non-space character, which also
  // trims both ends.
  let pendingSpace: Omit<ExtractedRun, 't'> | null = null;
  let started = false;
  const push = (ch: string, look: Omit<ExtractedRun, 't'>): void => {
    const last = runs[runs.length - 1];
    if (last && sameLook(last, look)) last.t += ch;
    else runs.push({ t: ch, ...look });
  };
  node.descendants((child) => {
    if (!child.isText) return true;
    const look = lookOf(child);
    for (const ch of child.text ?? '') {
      if (/\s/.test(ch)) {
        // A space between two words keeps the look of the run it sat in.
        if (started && !pendingSpace) pendingSpace = look;
        continue;
      }
      if (pendingSpace) {
        push(' ', pendingSpace);
        pendingSpace = null;
      }
      push(ch, look);
      started = true;
    }
    return false;
  });
  if (!runs.some((r) => r.hl || r.u || r.b || r.e || r.i)) return undefined;
  return runs;
}
