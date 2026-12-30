import type {
  ModPanelWhen,
  ModStatusPillSlot,
  ModUiSnapshot,
} from '@n8n-werk/protocol/host-api/mods';
import {EyeIcon, EyeOffIcon, PencilIcon, RotateCcwIcon} from 'lucide-react';
import {createElement, type ReactElement, useState} from 'react';

import {Button} from '@/components/ui/button';
import {shortcutHint} from '@/lib/shortcuts';

import {ModIconPicker} from './mod-icon-picker';
import {ModSlotLabelDialog} from './mod-slot-label';
import {type ModSlotLabel, saveSlotLabel} from './slot-label';
import {modIcon, useModUiContext} from './use-mod-ui';

const PILL_PLACES: Record<ModStatusPillSlot, string> = {
  windowbar: 'Pill in the title bar',
  composer: 'Pill by the message box',
  'sidebar-footer': 'Pill at the foot of the sidebar',
  bots: 'Pill on the Bots page',
};

const PANEL_PLACES: Record<ModPanelWhen, string> = {
  always: 'Panel tab',
  thread: 'Panel tab, in threads',
  git: 'Panel tab, in Git projects',
};

const ARTIFACT_PLACES: Record<ModPanelWhen, string> = {
  always: 'Tab in the new tab menu',
  thread: 'Tab in the new tab menu, in threads',
  git: 'Tab in the new tab menu, in Git projects',
};

interface Row {
  key: string;
  label: string;
  place: string;
  icon?: string;
  /** Pages and panels, which the user can rename. */
  slot?: ModSlotLabel;
  /** Pills, which the user can give another icon or hide. */
  pill?: ModSlotLabel & {hidden?: boolean};
}

/** Everything one mod has put into n8n Werk right now, each with where it shows. */
function rowsFor(modId: string, ui: ModUiSnapshot): Row[] {
  const rows: Row[] = [];

  for (const p of ui.railPages) {
    if (p.modId !== modId) continue;
    rows.push({
      key: `rail:${p.id}`,
      label: p.title,
      place: 'Page in the left rail',
      icon: p.icon,
      slot: {kind: 'rail', ...p},
    });
  }

  for (const p of ui.panels) {
    if (p.modId !== modId) continue;
    rows.push({
      key: `panel:${p.id}`,
      label: p.title,
      place: PANEL_PLACES[p.when ?? 'always'],
      icon: p.icon,
      slot: {kind: 'panel', ...p},
    });
  }

  for (const a of ui.artifacts ?? []) {
    if (a.modId !== modId) continue;
    rows.push({
      key: `artifact:${a.id}`,
      label: a.title,
      place: ARTIFACT_PLACES[a.when ?? 'always'],
      icon: a.icon,
    });
  }

  for (const c of ui.commands) {
    if (c.modId === modId)
      rows.push({
        key: `cmd:${c.id}`,
        label: c.title,
        place: `Command in ${shortcutHint('palette') ?? 'the command palette'}`,
        icon: c.icon,
      });
  }

  const menus = [
    [ui.threadMenus, 'Item in the thread menu'],
    [ui.workspaceMenus, 'Item in the workspace menu'],
    [ui.sourceControlMenus, 'Item in the Source Control menu'],
  ] as const;

  for (const [items, place] of menus) {
    for (const m of items) {
      if (m.modId === modId)
        rows.push({
          key: `${place}:${m.id}`,
          label: m.label,
          place,
          icon: m.icon,
        });
    }
  }

  for (const s of ui.statusPills) {
    if (s.modId !== modId) continue;
    rows.push({
      key: `pill:${s.id}`,
      label: s.label,
      place: PILL_PLACES[s.slot],
      icon: s.icon,
      pill: {kind: 'pill', ...s, title: s.label},
    });
  }

  for (const b of ui.composerBanners) {
    if (b.modId === modId)
      rows.push({
        key: `banner:${b.id}`,
        label: b.text,
        place: b.threadId
          ? 'Banner over the message box, in one thread'
          : 'Banner over the message box',
        icon: b.icon,
      });
  }

  const badges = ui.threadBadges.filter(b => b.modId === modId);
  const byLabel = new Map<string, {count: number; icon?: string}>();

  for (const b of badges) {
    const seen = byLabel.get(b.label);
    byLabel.set(b.label, {
      count: (seen?.count ?? 0) + 1,
      icon: seen?.icon ?? b.icon,
    });
  }

  for (const [label, {count, icon}] of byLabel) {
    rows.push({
      key: `badge:${label}`,
      label,
      place: `Badge on ${count} ${count === 1 ? 'thread' : 'threads'}`,
      icon,
    });
  }

  return rows;
}

/** One thing a mod can do behind the scenes, in words, with the specifics under it (which tools, events or apps). */
export interface ModAccessLine {
  label: string;
  details?: readonly {
    key: string;
    text: string;
    /** For mod authors: the ID or namespace behind the words, shown on hover. */
    hint?: string;
  }[];
}

/**
 * What a mod does: what it has put into n8n Werk, each with where it shows and what the user can change, then the
 * access it has behind the scenes. Before it's on, the access leads, since that's what to check before turning it on.
 */
export function ModContributions({
  modId,
  active,
  canAdd,
  access,
}: {
  modId: string;
  active: boolean;
  /** It may add pages, panels, pills and the like, which only show once it's on. */
  canAdd: boolean;
  /** What else it can do, in words. */
  access: readonly ModAccessLine[];
}): ReactElement {
  const {snapshot} = useModUiContext();
  const [editing, setEditing] = useState<ModSlotLabel | null>(null);
  const rows = rowsFor(modId, snapshot);

  const accessList = access.length > 0 && (
    <ul className="flex flex-col gap-1.5">
      {access.map(line => (
        <AccessItem key={line.label} line={line} />
      ))}
    </ul>
  );

  return (
    <div className="border-t border-hairline-soft pt-3.5">
      <p className="mb-2 type-caption font-semibold text-ink">What it does</p>
      {active ? (
        <>
          {rows.length === 0 ? (
            <p className="type-caption text-muted-ink">
              Nothing you can see. It works in the background.
            </p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {rows.map(row => (
                <ContributionRow key={row.key} row={row} onEdit={setEditing} />
              ))}
            </ul>
          )}
          {accessList && (
            <>
              <p className="mt-3.5 mb-1.5 type-caption text-ink">
                Behind the scenes, it can:
              </p>
              {accessList}
            </>
          )}
        </>
      ) : (
        // Off: nothing it adds is showing yet, so say what it would be able to do, adding included.
        <>
          <p className="mb-1.5 type-caption text-ink">When it’s on, it can:</p>
          <ul className="flex flex-col gap-1.5">
            {canAdd && (
              <li className="type-caption text-muted-ink">
                Add panels, pages, badges and commands to n8n Werk
              </li>
            )}
            {access.map(line => (
              <AccessItem key={line.label} line={line} />
            ))}
            {!canAdd && access.length === 0 && (
              <li className="type-caption text-muted-ink">
                Run in the background, without access to anything else
              </li>
            )}
          </ul>
        </>
      )}
      {editing && (
        <ModSlotLabelDialog slot={editing} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

/** One line of access, with its specifics indented under it. */
function AccessItem({line}: {line: ModAccessLine}): ReactElement {
  return (
    <li className="type-caption text-muted-ink">
      {line.label}
      {line.details && line.details.length > 0 && (
        <ul className="mt-1 flex flex-col gap-1 border-l border-hairline-soft pl-2.5">
          {line.details.map(detail => (
            <li
              key={detail.key}
              title={detail.hint}
              className="break-words text-muted-soft"
            >
              {detail.text}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

const ROW_BUTTON = 'text-muted-ink hover:text-ink';

/** One thing the mod adds: its icon, name and where it shows, with what the user can change about it. */
function ContributionRow({
  row,
  onEdit,
}: {
  row: Row;
  onEdit: (slot: ModSlotLabel) => void;
}): ReactElement {
  const {slot, pill} = row;
  const renamed = Boolean(slot && (slot.officialTitle || slot.customIcon));
  const hidden = Boolean(pill?.hidden);

  return (
    <li className="group/row -mx-1.5 flex min-w-0 items-center gap-2.5 rounded-(--radius-control) px-1.5 py-1 hover:bg-floor-hover">
      {pill ? (
        <ModIconPicker
          compact
          modName={pill.title}
          icon={pill.icon}
          custom={Boolean(pill.customIcon)}
          onChange={icon => void saveSlotLabel(pill, {icon})}
        />
      ) : (
        <span className="flex size-6 shrink-0 items-center justify-center">
          {createElement(modIcon(row.slot ?? row.icon), {
            size: 14,
            className: 'text-muted-ink',
            'aria-hidden': true,
          })}
        </span>
      )}
      <div className={hidden ? 'min-w-0 flex-1 opacity-60' : 'min-w-0 flex-1'}>
        <p className="truncate type-caption text-ink">{row.label}</p>
        <p className="truncate type-caption text-muted-ink">
          {row.place}
          {hidden && ' · Hidden'}
          {slot?.officialTitle && ` · was “${slot.officialTitle}”`}
        </p>
      </div>
      {slot && (
        <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
          {renamed && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Reset ${row.label}`}
              title="Reset"
              className={ROW_BUTTON}
              onClick={() =>
                void saveSlotLabel(slot, {title: null, icon: null})
              }
            >
              <RotateCcwIcon className="size-3.5" />
            </Button>
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Change name and icon of ${row.label}`}
            title="Change name and icon"
            className={ROW_BUTTON}
            onClick={() => onEdit(slot)}
          >
            <PencilIcon className="size-3.5" />
          </Button>
        </div>
      )}
      {pill && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={hidden ? `Show ${row.label}` : `Hide ${row.label}`}
          aria-pressed={hidden}
          title={hidden ? 'Show' : 'Hide'}
          // A hidden pill keeps its button showing, so the way back is in plain sight.
          className={
            hidden
              ? ROW_BUTTON
              : `${ROW_BUTTON} opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100`
          }
          onClick={() => void saveSlotLabel(pill, {hidden: !hidden})}
        >
          {hidden ? (
            <EyeOffIcon className="size-3.5" />
          ) : (
            <EyeIcon className="size-3.5" />
          )}
        </Button>
      )}
    </li>
  );
}
