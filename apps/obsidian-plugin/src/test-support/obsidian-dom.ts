// jsdom supplies the DOM. Add the Obsidian element helpers exercised by the UI.
export function createObsidianElement<K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  function createChild<T extends keyof HTMLElementTagNameMap>(
    childTag: T, options?: { cls?: string; attr?: Record<string, string> },
  ) {
    const child = createObsidianElement(childTag);
    if (options?.cls) child.className = options.cls;
    for (const [name, value] of Object.entries(options?.attr ?? {})) child.setAttribute(name, value);
    return element.appendChild(child);
  }
  return Object.assign(element, {
    addClass: (cls: string) => element.classList.add(cls),
    removeClass: (cls: string) => element.classList.remove(cls),
    toggleClass: (cls: string, enabled: boolean) => element.classList.toggle(cls, enabled),
    empty: () => element.replaceChildren(),
    createEl: createChild,
    createSpan: (options?: { cls?: string; attr?: Record<string, string> }) => createChild("span", options),
  });
}
