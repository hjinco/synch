// jsdom returns the tag-specific HTML element, but lib.dom types createElementNS
// as HTMLElement for every XHTML tag.
function htmlElement<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K];
function htmlElement(doc: Document, tag: keyof HTMLElementTagNameMap): HTMLElement {
  return doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
}

function options(info?: DomElementInfo | string): DomElementInfo {
  return typeof info === "string" ? { cls: info } : info ?? {};
}

// Implement the subset of Obsidian's DOM helpers used by the plugin UI tests.
const createTestElement: typeof createEl = (tag, info, callback) => {
  const { parent, prepend, cls, text, attr, title, type, value, placeholder, href } = options(info);
  const element = htmlElement(parent?.ownerDocument ?? activeDocument, tag);
  if (cls) element.className = Array.isArray(cls) ? cls.join(" ") : cls;
  if (text !== undefined) element.append(text);
  for (const [name, val] of Object.entries({ title, type, value, placeholder, href, ...attr })) {
    if (val != null) element.setAttribute(name, String(val));
  }
  if (parent) parent.insertBefore(element, prepend ? parent.firstChild : null);
  callback?.(element);
  return element;
};

const createTestFragment: typeof createFragment = (callback) => {
  const fragment = new DocumentFragment();
  callback?.(fragment);
  return fragment;
};

export function installObsidianDom(): void {
  Object.assign(window, { createEl: createTestElement, createFragment: createTestFragment });
  Object.assign(Node.prototype, {
    createEl(this: Node, tag, info, callback) {
      return createTestElement(tag, { ...options(info), parent: this }, callback);
    },
    createDiv(this: Node, info, callback) {
      return createTestElement("div", { ...options(info), parent: this }, callback);
    },
    createSpan(this: Node, info, callback) {
      return createTestElement("span", { ...options(info), parent: this }, callback);
    },
    empty(this: Node) {
      while (this.firstChild) this.removeChild(this.firstChild);
    },
  } satisfies Pick<Node, "createEl" | "createDiv" | "createSpan" | "empty">);
  Object.assign(Element.prototype, {
    setText(this: Element, value: string | DocumentFragment) {
      this.textContent = typeof value === "string" ? value : value.textContent ?? "";
    },
    addClass(this: Element, ...classes) {
      this.classList.add(...classes);
    },
    removeClass(this: Element, ...classes) {
      this.classList.remove(...classes);
    },
    toggleClass(this: Element, classes, enabled) {
      for (const cls of Array.isArray(classes) ? classes : [classes]) {
        this.classList.toggle(cls, enabled);
      }
    },
  } satisfies Pick<Element, "setText" | "addClass" | "removeClass" | "toggleClass">);
}
