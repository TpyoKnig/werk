import type {
  ModMenuContribution,
  ModRenderContext,
  ModUiActionInput,
} from '@n8n-werk/protocol/host-api/mods';
import type {ComponentType, ReactNode} from 'react';

import {menuMetaClass} from '@/components/ui/menu-styles';
import {cn} from '@/lib/utils';

import {ModBoundary} from './mod-boundary';
import {runModAction} from './run-mod-action';
import {modIcon} from './use-mod-ui';

/** The items mods add to one of the app's menus. `Item` is that menu's own item, so they look like the rest. */
export function ModMenuItems({
  items,
  kind,
  context,
  icons = true,
  Item,
}: {
  items: readonly ModMenuContribution[];
  kind: Exclude<ModUiActionInput['kind'], 'command'>;
  context: ModRenderContext;
  /** Off in menus whose own items have none. */
  icons?: boolean;
  Item: ComponentType<{
    title?: string;
    onClick?: () => void;
    children?: ReactNode;
  }>;
}) {
  return items.map(item => {
    const Icon = modIcon(item.icon);

    return (
      <ModBoundary
        key={`${item.modId}:${item.id}`}
        name={item.modId}
        resetKey={item}
      >
        <Item
          title={item.label}
          onClick={() =>
            void runModAction(item, {kind, itemId: item.id, context})
          }
        >
          {icons && <Icon size={13} />}
          <span className="min-w-0 truncate">{item.label}</span>
          {/* Says whose item it is, next to the app's own. */}
          <span className={cn(menuMetaClass, 'max-w-24 truncate pl-2')}>
            {item.modName}
          </span>
        </Item>
      </ModBoundary>
    );
  });
}
