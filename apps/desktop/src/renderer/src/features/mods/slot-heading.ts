/** The user's name and icon for a panel or page, when they changed either; the view's own heading otherwise. */
export function slotHeading(slot: {
  title: string;
  officialTitle?: string;
  customIcon?: string;
}): {title?: string; icon?: string} | undefined {
  if (!slot.officialTitle && !slot.customIcon) return undefined;

  return {
    ...(slot.officialTitle ? {title: slot.title} : {}),
    ...(slot.customIcon ? {icon: slot.customIcon} : {}),
  };
}
