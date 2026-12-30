import {JSONUIProvider, Renderer} from '@json-render/react';
import {parseScratchpadDeepLink} from '@n8n-werk/protocol';
import {
  type ShowViewInput,
  type ViewElement,
  type ViewSpec,
  checkView,
} from '@n8n-werk/protocol/host-api/views';
import type {LucideIcon} from 'lucide-react';
import {Fragment, useMemo, useRef, useState} from 'react';

import {useArtifacts} from '@/features/artifacts/context';
import {kindOf, targetId} from '@/features/mentions/mention';
import {host} from '@/lib/host';
import {useOpenWebLink} from '@/lib/web-link-context';
import {modifiedClick, webUrl} from '@/lib/web-links';

import {Band, Card, Chip, Footer, Inline, Panel, TabChips} from './view-kit';
import {viewRegistry} from './view-registry';
import {
  FLUSH,
  type RowsLayout,
  RowsLayoutContext,
  ViewSpecContext,
  type ViewValues,
  ViewValuesContext,
  iconOf,
} from './view-shared';

function rowsLayoutFor(spec: ViewSpec, key: string): RowsLayout {
  const el = spec.elements[key];
  if (!el || el.type !== 'Rows') return {aligned: false, hasButton: false};

  const rows = el.children
    .map(c => spec.elements[c])
    .filter((c): c is ViewElement => c?.type === 'Row');

  const hasSub = rows.some(r => Boolean(r.props.sub));
  const hasTile = rows.some(r => Boolean(r.props.tile));
  const hasButton = rows.some(r => Boolean(r.props.button));

  return {
    aligned: hasSub && !hasTile,
    hasButton,
  };
}

/** Whether an element is only buttons: a Button, or a Stack holding nothing but Buttons. */
function onlyButtons(spec: ViewSpec, key: string): boolean {
  const el = spec.elements[key];
  if (!el) return false;
  if (el.type === 'Button') return true;

  return (
    el.type === 'Stack' &&
    el.children.length > 0 &&
    el.children.every(c => spec.elements[c]?.type === 'Button')
  );
}

/**
 * Splits an element into the card's parts: a Stack's children become the panel's bands, split by hairlines, and its
 * trailing buttons move to the footer, as a subagent card's actions sit under its panel.
 */
function layout(
  spec: ViewSpec,
  key: string,
): {bands: string[]; actions: string[]} {
  const el = spec.elements[key]!;
  const top =
    el.type === 'Stack' && el.props.direction !== 'horizontal'
      ? el.children
      : [key];

  let cut = top.length;
  while (cut > 0 && onlyButtons(spec, top[cut - 1]!)) cut--;
  const actions = top
    .slice(cut)
    .flatMap(k =>
      spec.elements[k]!.type === 'Button' ? [k] : spec.elements[k]!.children,
    );

  return {bands: top.slice(0, cut), actions};
}

const isFlush = (spec: ViewSpec, key: string): boolean => {
  const el = spec.elements[key]!;

  return (
    FLUSH.has(el.type) || (el.type === 'Form' && el.props.layout !== 'grid')
  );
};

/** Fills {name} in a reply with what the reader picked or typed. */
function fill(text: string, values: Map<string, string | string[]>): string {
  return text.replace(/\{([\w-]+)\}/g, (all, name: string) => {
    const v = values.get(name);
    if (v === undefined) return all;

    return Array.isArray(v) ? v.join(', ') : v;
  });
}

/**
 * A view the agent showed with show_view, drawn in place from the call's own input: no frame, no file, no check out of
 * sight, so it is there the moment the call ends. It is built like the subagent card: a header with an icon, title,
 * "· meta" and a quiet right side; an inset panel of bands; and a footer with the source and the card's buttons.
 * Buttons send their reply as the user's next message (queued behind a running turn), or open a link: a web page,
 * where "Open web links in" says, or a thread by its `loop://thread/<id>`, even one hidden from the sidebar.
 */
export function ViewCard({
  callId,
  input,
  icon,
  onRpc,
}: {
  callId: string;
  input: unknown;
  /** Draws this in the header instead of the view's own icon (a user's pick, which needs no short-name lookup). */
  icon?: LucideIcon;
  onRpc?: (
    method: string,
    payload: unknown,
    values: Record<string, string | string[]>,
  ) => void | Promise<void>;
}) {
  const {fix, onDraft, openScratchpad} = useArtifacts();
  const openWebLink = useOpenWebLink();
  // An action doesn't say how its button was pressed.
  const modified = useRef(false);
  const given = input as Partial<ShowViewInput> | undefined;
  const checked = useMemo(() => checkView(given?.spec), [given?.spec]);
  const store = useRef(new Map<string, string | string[]>());
  const values = useMemo<ViewValues>(
    () => ({
      get: n => store.current.get(n),
      set: (n, v) => void store.current.set(n, v),
    }),
    [],
  );

  const handlers = useMemo(
    () => ({
      reply: (params: Record<string, unknown>) => {
        const text = fill(String(params.text ?? ''), store.current)
          .trim()
          .slice(0, 2000);

        if (!text) return;
        if (fix) fix.send(text, `view:${callId}:${text}`);
        else onDraft?.(text);
      },
      open: (params: Record<string, unknown>) => {
        const url = String(params.url ?? '');
        const thread = kindOf(url) === 'thread' ? targetId(url) : undefined;
        if (thread) return void host.openThread(thread);
        const scratchpad = parseScratchpadDeepLink(url);
        if (scratchpad) return void openScratchpad?.(scratchpad);
        const page = webUrl(url);
        if (page) openWebLink(page, {modified: modified.current});
      },
      rpc: (params: Record<string, unknown>) => {
        const method = String(params.method ?? '').trim();
        if (!method || !onRpc) return;
        const formValues: Record<string, string | string[]> = {};
        for (const [k, v] of store.current) formValues[k] = v;
        void onRpc(method, params.payload, formValues);
      },
    }),
    [fix, onDraft, openScratchpad, callId, onRpc, openWebLink],
  );

  const rootTabs =
    checked.ok && checked.spec.elements[checked.spec.root]?.type === 'Tabs';

  const tabsProps = rootTabs
    ? (checked.spec.elements[checked.spec.root]!.props as {
        tabs: {label: string; value?: string}[];
        selected?: number;
      })
    : undefined;

  const [tab, setTab] = useState(tabsProps?.selected ?? 0);

  if (!checked.ok) return null;
  const spec = checked.spec;
  const body = rootTabs
    ? (spec.elements[spec.root]!.children[tab] ??
      spec.elements[spec.root]!.children[0]!)
    : spec.root;

  const {bands, actions} = layout(spec, body);
  const Icon = icon ?? iconOf(given?.icon) ?? iconOf('grid')!;
  const tabsInHeader = Boolean(
    tabsProps && tabsProps.tabs.length <= 3 && !given?.status && !given?.right,
  );

  const draw = (root: string) => (
    <Renderer spec={{...spec, root} as never} registry={viewRegistry} />
  );

  return (
    <div
      className="w-full py-0.5"
      data-view={callId}
      onClickCapture={e => {
        modified.current = modifiedClick(e);
      }}
      // What a quote of it says it's of, and where to find it again (features/comments).
      data-quote-title={given?.title ?? 'View'}
      data-quote-item={callId}
    >
      <JSONUIProvider registry={viewRegistry} handlers={handlers}>
        <ViewSpecContext.Provider value={spec}>
          <ViewValuesContext.Provider value={values}>
            <Card
              icon={Icon}
              title={<Inline text={given?.title ?? 'View'} />}
              meta={given?.meta}
              right={
                tabsInHeader && tabsProps ? (
                  <TabChips
                    tabs={tabsProps.tabs}
                    value={tab}
                    onChange={setTab}
                  />
                ) : given?.status ? (
                  <Chip tone={given.status.tone}>{given.status.label}</Chip>
                ) : (
                  given?.right
                )
              }
            >
              {tabsProps && !tabsInHeader && (
                <div className="px-4 pb-2">
                  <TabChips
                    tabs={tabsProps.tabs}
                    value={tab}
                    onChange={setTab}
                  />
                </div>
              )}
              <Panel key={body}>
                {bands.map(key => (
                  <Band key={key} flush={isFlush(spec, key)}>
                    <RowsLayoutContext.Provider
                      value={rowsLayoutFor(spec, key)}
                    >
                      {draw(key)}
                    </RowsLayoutContext.Provider>
                  </Band>
                ))}
              </Panel>
              {(actions.length > 0 || given?.source) && (
                <Footer source={given?.source}>
                  {actions.map(key => (
                    <Fragment key={key}>{draw(key)}</Fragment>
                  ))}
                </Footer>
              )}
            </Card>
          </ViewValuesContext.Provider>
        </ViewSpecContext.Provider>
      </JSONUIProvider>
    </div>
  );
}
