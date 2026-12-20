import type { Plugin as ObsidianPlugin } from "obsidian";

type RequestUrlMock = (input: unknown) => Promise<unknown>;

let requestUrlMock: RequestUrlMock | null = null;
let language = "en";
const buttonComponents: MockButtonComponent[] = [];
const textComponents: MockTextComponent[] = [];
const toggleComponents: MockToggleComponent[] = [];
const dropdownComponents: MockDropdownComponent[] = [];
const progressBarComponents: MockProgressBarComponent[] = [];
const extraButtonComponents: MockExtraButtonComponent[] = [];
const createdElementTexts: string[] = [];
const markdownRenderCalls: MarkdownRenderCall[] = [];
const settingNames: string[] = [];
const settingDescriptions: string[] = [];
const settingClasses: string[][] = [];
const settings: Setting[] = [];
const createdElements: StoredElementRecord[] = [];
const openModals: Modal[] = [];
const openedMenus: Menu[] = [];
const notices: Array<{ message: string; timeout?: number }> = [];

interface CreatedElementRecord {
  tag: string;
  text: string;
  classes: string[];
  attributes: Record<string, string>;
}

interface StoredElementRecord extends CreatedElementRecord {
  removed: boolean;
  element: MockElement;
}

interface MarkdownRenderCall {
  app: unknown;
  markdown: string;
  sourcePath: string;
  component: unknown;
}

export class MockElement {
  text = "";
  disabled = false;
  readonly attributes: Record<string, string>;
  private shown = true;
  private readonly children: MockElement[] = [];
  private readonly eventListeners = new Map<string, Array<(event?: unknown) => void>>();

  constructor(private readonly record: StoredElementRecord | null = null) {
    this.attributes = record ? record.attributes : {};
  }

  get id(): string {
    return this.attributes.id ?? "";
  }

  set id(value: string) {
    if (value) {
      this.attributes.id = value;
    } else {
      delete this.attributes.id;
    }
  }

  get textContent(): string {
    return this.text;
  }

  set textContent(value: string) {
    this.setText(value);
  }

  isShown(): boolean {
    return this.shown;
  }

  setShown(shown: boolean): void {
    this.shown = shown;
  }

  empty(): void {
    for (const child of this.children) {
      child.remove();
    }
    this.children.length = 0;
  }

  addClass(value: string): void {
    if (!this.record) {
      return;
    }
    for (const name of value.split(/\s+/).filter(Boolean)) {
      if (!this.record.classes.includes(name)) {
        this.record.classes.push(name);
      }
    }
  }

  removeClass(value: string): void {
    if (this.record) {
      this.record.classes = this.record.classes.filter((name) => name !== value);
    }
  }

  toggleClass(value: string, enabled: boolean): void {
    if (enabled) {
      this.addClass(value);
      return;
    }

    this.removeClass(value);
  }

  createEl(tag: string, options?: { text?: string; cls?: string }): MockElement {
    return this.createChild(tag, options);
  }

  createSpan(options?: { text?: string; cls?: string }): MockElement {
    return this.createChild("span", options);
  }

  createDiv(options?: { text?: string; cls?: string }): MockElement {
    return this.createChild("div", options);
  }

  private createChild(tag: string, options?: { text?: string; cls?: string }): MockElement {
    const record = {
      tag,
      text: options?.text ?? "",
      classes: [] as string[],
      attributes: {} as Record<string, string>,
      removed: false,
    } as StoredElementRecord;
    const element = new MockElement(record);
    record.element = element;
    createdElements.push(record);
    this.children.push(element);
    if (options?.cls) {
      element.addClass(options.cls);
    }
    if (options?.text) {
      element.text = options.text;
      createdElementTexts.push(options.text);
    }
    return element;
  }

  setText(value: string): void {
    this.text = value;
    if (this.record) {
      this.record.text = value;
    }
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  remove(): void {
    if (this.record) {
      this.record.removed = true;
    }
    for (const child of this.children) {
      child.remove();
    }
    this.children.length = 0;
  }

  addEventListener(name: string, callback: (event: unknown) => void): void {
    const callbacks = this.eventListeners.get(name) ?? [];
    callbacks.push(callback);
    this.eventListeners.set(name, callbacks);
  }

  click(): void {
    if (this.disabled) {
      return;
    }
    for (const callback of this.eventListeners.get("click") ?? []) {
      callback({ type: "click" });
    }
  }

  dispatchEvent(event: { type?: string }): boolean {
    const name = event.type;
    if (!name) {
      return true;
    }
    for (const callback of this.eventListeners.get(name) ?? []) {
      callback(event);
    }
    return true;
  }
}

export class MockButtonComponent {
  buttonEl = Object.assign(new MockSettingElement(), { click: () => { void this.click(); } });
  text = "";
  disabled = false;
  destructive = false;
  cta = false;
  private clickCallback: (() => unknown) | null = null;

  constructor(private readonly dismiss?: () => void) {}

  setButtonText(value: string): this {
    this.text = value;
    return this;
  }

  setSecondary(): this {
    return this;
  }

  setCta(): this {
    this.cta = true;
    return this;
  }

  setDestructive(): this {
    this.destructive = true;
    return this;
  }

  setDisabled(value: boolean): this {
    this.disabled = value;
    return this;
  }

  onClick(callback: () => unknown): this {
    this.clickCallback = callback;
    return this;
  }

  async click(): Promise<void> {
    if (this.disabled) {
      return;
    }

    this.buttonEl.addClass("mod-loading");
    try {
      const keepOpen = await this.clickCallback?.();
      if (!keepOpen) this.dismiss?.();
    } finally {
      this.buttonEl.removeClass("mod-loading");
    }
  }
}

export class MockTextComponent {
  private keydownCallback: ((event: MockKeyboardEvent) => void) | null = null;
  private readonly inputAttributes: Record<string, string> = {};
  inputEl = {
    type: "text",
    value: "",
    autocomplete: "",
    readOnly: false,
    attributes: this.inputAttributes,
    get id(): string {
      return this.attributes.id ?? "";
    },
    set id(value: string) {
      if (value) {
        this.attributes.id = value;
      } else {
        delete this.attributes.id;
      }
    },
    setAttribute: (name: string, value: string): void => {
      this.inputAttributes[name] = value;
    },
    getAttribute: (name: string): string | null =>
      Object.prototype.hasOwnProperty.call(this.inputAttributes, name)
        ? this.inputAttributes[name]
        : null,
    removeAttribute: (name: string): void => {
      delete this.inputAttributes[name];
    },
    rows: 0,
    classList: {
      add(_value: string): void {},
    },
    focus(): void {},
    select(): void {},
    addEventListener: (name: string, callback: (event: MockKeyboardEvent) => void): void => {
      if (name === "keydown") {
        this.keydownCallback = callback;
      }
    },
  };
  value = "";
  placeholder = "";
  disabled = false;
  private changeCallback: ((value: string) => void | Promise<void>) | null = null;

  setPlaceholder(value: string): this {
    this.placeholder = value;
    return this;
  }

  setValue(value: string): this {
    this.value = value;
    this.inputEl.value = value;
    return this;
  }

  setDisabled(value: boolean): this {
    this.disabled = value;
    return this;
  }

  onChange(callback: (value: string) => void | Promise<void>): this {
    this.changeCallback = callback;
    return this;
  }

  async change(value: string): Promise<void> {
    this.value = value;
    await this.changeCallback?.(value);
  }

  async pressKey(key: string, isComposing = false): Promise<void> {
    if (this.disabled) {
      return;
    }

    this.keydownCallback?.({
      key,
      isComposing,
      preventDefault(): void {},
    });
    await Promise.resolve();
  }
}

interface MockKeyboardEvent {
  key: string;
  isComposing: boolean;
  preventDefault(): void;
}

class MockTextAreaComponent extends MockTextComponent {}

export class MockToggleComponent {
  toggleEl = new MockSettingElement();
  value = false;
  disabled = false;
  private changeCallback: ((value: boolean) => void | Promise<void>) | null = null;

  setValue(value: boolean): this {
    this.value = value;
    return this;
  }

  setDisabled(value: boolean): this {
    this.disabled = value;
    return this;
  }

  onChange(callback: (value: boolean) => void | Promise<void>): this {
    this.changeCallback = callback;
    return this;
  }

  async change(value: boolean): Promise<void> {
    if (this.disabled) {
      return;
    }

    this.value = value;
    await this.changeCallback?.(value);
  }
}

export class MockProgressBarComponent {
  value = 0;

  setValue(value: number): this {
    this.value = value;
    return this;
  }
}

export class MockDropdownComponent {
  options = new Map<string, string>();
  value = "";
  selectEl = new MockElement();
  private changeCallback: ((value: string) => void | Promise<void>) | null = null;

  addOption(value: string, display: string): this {
    this.options.set(value, display);
    return this;
  }

  setValue(value: string): this {
    this.value = value;
    return this;
  }

  onChange(callback: (value: string) => void | Promise<void>): this {
    this.changeCallback = callback;
    return this;
  }

  async change(value: string): Promise<void> {
    this.value = value;
    await this.changeCallback?.(value);
  }
}

export class MockExtraButtonComponent {
  disabled = false;
  icon = "";
  tooltip = "";
  private clickCallback: (() => void | Promise<void>) | null = null;
  extraSettingsEl = {
    classes: [] as string[],
    attributes: {} as Record<string, string>,
    addClass: (value: string): void => {
      this.extraSettingsEl.classes.push(value);
    },
    setAttribute: (name: string, value: string): void => {
      this.extraSettingsEl.attributes[name] = value;
    },
    getAttribute: (name: string): string | null => this.extraSettingsEl.attributes[name] ?? null,
  };

  setDisabled(value: boolean): this {
    this.disabled = value;
    return this;
  }

  setIcon(value: string): this {
    this.icon = value;
    return this;
  }

  setTooltip(value: string): this {
    this.tooltip = value;
    return this;
  }

  onClick(callback: () => void | Promise<void>): this {
    this.clickCallback = callback;
    return this;
  }

  async click(): Promise<void> {
    if (this.disabled) {
      return;
    }

    await this.clickCallback?.();
  }
}

export const apiVersion = "1.13.0";

export class App {
  private readonly secrets = new Map<string, string>();
  private readonly localStorage = new Map<string, unknown>();

  secretStorage = {
    getSecret: (key: string): string | undefined => this.secrets.get(key),
    setSecret: (key: string, value: string): void => {
      if (!/^[a-z0-9-]{1,64}$/.test(key)) {
        throw new Error("Invalid secret ID");
      }

      this.secrets.set(key, value);
    },
  };

  loadLocalStorage(key: string): unknown {
    return this.localStorage.get(key) ?? null;
  }

  saveLocalStorage(key: string, data: unknown): void {
    if (data === null) {
      this.localStorage.delete(key);
      return;
    }

    this.localStorage.set(key, data);
  }
}

export const Platform = {
  isDesktop: true,
  isMobile: false,
  isDesktopApp: false,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
};

export class TAbstractFile {
  constructor(public path: string) {}
}

export class TFile extends TAbstractFile {}

export class TFolder extends TAbstractFile {}

export class Plugin {
  app = new App();
  manifest = {
    name: "Synchrun",
    version: "0.0.1",
  };

  async loadData(): Promise<unknown> {
    return null;
  }

  async saveData(_value: unknown): Promise<void> {}

  register(_callback: () => unknown): void {}

  registerObsidianProtocolHandler(
    _action: string,
    _handler: (params: Record<string, string>) => unknown,
  ): void {}

  registerEvent(ref: unknown): unknown {
    return ref;
  }

  registerInterval(id: number): number {
    return id;
  }

  registerEditorExtension(_extension: unknown): void {}
}

/** Adapt the deliberately partial Obsidian host at the test boundary. */
export function createMockPlugin(): ObsidianPlugin {
  return new Plugin() as unknown as ObsidianPlugin;
}

export class Modal {
  modalEl = new MockElement();
  containerEl = new MockElement();
  contentEl = new MockElement();
  titleEl = new MockElement();

  constructor(public app: unknown) {}

  setTitle(title: string): this {
    this.titleEl.setText(title);
    return this;
  }

  open(): void {
    openModals.push(this);
    this.onOpen();
  }

  close(): void {
    const index = openModals.indexOf(this);
    if (index >= 0) openModals.splice(index, 1);
    this.onClose();
  }

  onOpen(): void {}

  onClose(): void {}
}

export class ConfirmationModal extends Modal {
  buttonContainerEl = new MockElement();

  addButton(configure: (button: MockButtonComponent) => void): this {
    const button = new MockButtonComponent(() => this.close());
    buttonComponents.push(button);
    configure(button);
    return this;
  }

  addCancelButton(text: string): this {
    return this.addButton((button) => button.setButtonText(text));
  }
}

export class Component {
  load(): void {}

  unload(): void {}
}

export class MarkdownRenderer {
  static async render(
    app: unknown,
    markdown: string,
    _el: unknown,
    sourcePath: string,
    component: unknown,
  ): Promise<void> {
    markdownRenderCalls.push({
      app,
      markdown,
      sourcePath,
      component,
    });
  }
}

export class PluginSettingTab {
  containerEl = new MockElement();
  settingItems: unknown[] = [];

  constructor(public app: unknown, public plugin: unknown) {}

  getSettingDefinitions(): unknown[] {
    return [];
  }

  getControlValue(_key: string): unknown {
    return undefined;
  }

  setControlValue(_key: string, _value: unknown): void {}

  update(): void {}

  hide(): void {}
}

export class WorkspaceLeaf {}

export class ItemView {
  containerEl = new MockElement();
  contentEl = new MockElement();

  constructor(public leaf: WorkspaceLeaf) {}
}

export class MockSettingElement extends MockElement {
  ariaBusy: string | null = null;
  classes: string[] = [];
  detached = false;

  override addClass(value: string): void {
    if (!this.classes.includes(value)) {
      this.classes.push(value);
    }
  }

  removeClass(value: string): void {
    // Mutate in place: getSettingClasses tracks this array by reference.
    this.classes.splice(0, this.classes.length, ...this.classes.filter(
      (className) => className !== value,
    ));
  }

  toggleClass(value: string, enabled: boolean): void {
    if (enabled) {
      this.addClass(value);
      return;
    }

    this.removeClass(value);
  }

  get className(): string {
    return this.classes.join(" ");
  }

  set className(value: string) {
    this.classes.splice(0, this.classes.length, ...value.split(" ").filter(Boolean));
  }

  override remove(): void {
    this.detached = true;
  }
}

export class Setting {
  settingEl = new MockSettingElement();
  nameEl = new MockElement();
  descEl = new MockElement();
  controlEl = new MockElement();

  constructor(_containerEl: unknown) {
    settingClasses.push(this.settingEl.classes);
    settings.push(this);
  }

  private nameIndex: number | null = null;
  private descIndex: number | null = null;

  // A row shows a single name/description, so repeated calls replace the
  // recorded value instead of appending a phantom row.
  setName(value: string): this {
    if (this.nameIndex === null) {
      this.nameIndex = settingNames.length;
      settingNames.push(value);
    } else {
      settingNames[this.nameIndex] = value;
    }
    this.nameEl.setText(value);
    return this;
  }

  setDesc(value: string): this {
    if (this.descIndex === null) {
      this.descIndex = settingDescriptions.length;
      settingDescriptions.push(value);
    } else {
      settingDescriptions[this.descIndex] = value;
    }
    this.descEl.setText(value);
    return this;
  }

  setHeading(): this {
    return this;
  }

  private addComponent<T>(components: T[], component: T, configure: (component: T) => void): this {
    components.push(component);
    configure(component);
    return this;
  }

  addButton(callback: (button: MockButtonComponent) => void): this {
    return this.addComponent(buttonComponents, new MockButtonComponent(), callback);
  }

  addExtraButton(callback: (button: MockExtraButtonComponent) => void): this {
    return this.addComponent(extraButtonComponents, new MockExtraButtonComponent(), callback);
  }

  addText(callback: (text: MockTextComponent) => void): this {
    return this.addComponent(textComponents, new MockTextComponent(), callback);
  }

  addTextArea(callback: (text: MockTextAreaComponent) => void): this {
    return this.addComponent(textComponents, new MockTextAreaComponent(), callback);
  }

  addToggle(callback: (toggle: MockToggleComponent) => void): this {
    return this.addComponent(toggleComponents, new MockToggleComponent(), callback);
  }

  addDropdown(callback: (dropdown: MockDropdownComponent) => void): this {
    return this.addComponent(dropdownComponents, new MockDropdownComponent(), callback);
  }

  addProgressBar(callback: (progressBar: MockProgressBarComponent) => void): this {
    return this.addComponent(progressBarComponents, new MockProgressBarComponent(), callback);
  }
}

export class MockMenuItem {
  title = "";
  icon: string | null = null;
  disabled = false;
  isLabel = false;
  private clickCallback: ((evt: MouseEvent | KeyboardEvent) => unknown) | null = null;

  setTitle(title: string): this {
    this.title = title;
    return this;
  }

  setIcon(icon: string | null): this {
    this.icon = icon;
    return this;
  }

  setDisabled(disabled: boolean): this {
    this.disabled = disabled;
    return this;
  }

  setIsLabel(isLabel: boolean): this {
    this.isLabel = isLabel;
    return this;
  }

  onClick(callback: (evt: MouseEvent | KeyboardEvent) => unknown): this {
    this.clickCallback = callback;
    return this;
  }

  async click(evt: MouseEvent | KeyboardEvent = {} as MouseEvent): Promise<void> {
    if (this.disabled) {
      return;
    }
    await this.clickCallback?.(evt);
  }
}

export type MockMenuEntry =
  | { type: "item"; item: MockMenuItem }
  | { type: "separator" };

export class Menu {
  entries: MockMenuEntry[] = [];
  shownAtPosition: {
    position: { x: number; y: number; width?: number; overlap?: boolean; left?: boolean };
    doc?: Document;
  } | null = null;
  shownAtMouseEvent: MouseEvent | null = null;

  addItem(callback: (item: MockMenuItem) => unknown): this {
    const item = new MockMenuItem();
    callback(item);
    this.entries.push({ type: "item", item });
    return this;
  }

  addSeparator(): this {
    this.entries.push({ type: "separator" });
    return this;
  }

  showAtPosition(
    position: { x: number; y: number; width?: number; overlap?: boolean; left?: boolean },
    doc?: Document,
  ): this {
    this.shownAtPosition = { position, doc };
    openedMenus.push(this);
    return this;
  }

  showAtMouseEvent(evt: MouseEvent): this {
    this.shownAtMouseEvent = evt;
    openedMenus.push(this);
    return this;
  }

  get items(): MockMenuItem[] {
    return this.entries
      .filter((entry): entry is { type: "item"; item: MockMenuItem } => entry.type === "item")
      .map((entry) => entry.item);
  }
}

export class Notice {
  readonly messageEl = new MockElement();
  private readonly notice: { message: string; timeout?: number };

  constructor(message: string, timeout?: number) {
    this.notice = { message, timeout };
    notices.push(this.notice);
  }

  hide(): void {
    const index = notices.indexOf(this.notice);
    if (index >= 0) notices.splice(index, 1);
  }
}

export function setIcon(
  parent: { setAttribute(name: string, value: string): void },
  iconId: string,
): void {
  parent.setAttribute("data-icon", iconId);
}

export function setTooltip(
  parent: { setAttribute(name: string, value: string): void },
  tooltip: string,
  options?: { delay?: number; placement?: string },
): void {
  parent.setAttribute("data-tooltip", tooltip);
  if (options?.delay !== undefined) {
    parent.setAttribute("data-tooltip-delay", String(options.delay));
  }
  if (options?.placement) {
    parent.setAttribute("data-tooltip-placement", options.placement);
  }
}

export function setRequestUrlMock(mock: RequestUrlMock): void {
  requestUrlMock = mock;
}

export function getLanguage(): string {
  return language;
}

export function setLanguage(value: string): void {
  language = value;
}

export function findButton(text: string) {
  return buttonComponents.find((button) => button.text === text);
}

export function buttonTexts() {
  return buttonComponents.map((button) => button.text);
}

export function findLatestButton(text: string) {
  return getButtonComponents().reverse().find((button) => button.text === text);
}

export function getButtonComponents(): MockButtonComponent[] {
  return [...buttonComponents];
}

export function getTextComponents(): MockTextComponent[] {
  return [...textComponents];
}

export function getToggleComponents(): MockToggleComponent[] {
  return [...toggleComponents];
}

export function getDropdownComponents(): MockDropdownComponent[] {
  return [...dropdownComponents];
}

export function getProgressBarComponents(): MockProgressBarComponent[] {
  return [...progressBarComponents];
}

export function getExtraButtonComponents(): MockExtraButtonComponent[] {
  return [...extraButtonComponents];
}

export function getCreatedElementTexts(): string[] {
  return [...createdElementTexts];
}

export function getCreatedElements(): Array<CreatedElementRecord & { click: () => void }> {
  return createdElements
    .filter((element) => !element.removed)
    .map((element) => ({
      tag: element.tag,
      text: element.text,
      classes: [...element.classes],
      attributes: { ...element.attributes },
      click: () => element.element.click(),
    }));
}

export function findCreatedElement(
  predicate: (element: CreatedElementRecord) => boolean,
): MockElement | undefined {
  return [...createdElements]
    .reverse()
    .find((record) => !record.removed && predicate(record))?.element;
}

export function dispatchCreatedElementEvent(
  predicate: (element: CreatedElementRecord) => boolean,
  event: { type: string; [key: string]: unknown },
): boolean {
  const match = createdElements.find((element) => !element.removed && predicate(element));
  if (!match?.element) {
    return false;
  }
  match.element.dispatchEvent(event);
  return true;
}

export function getMarkdownRenderCalls(): MarkdownRenderCall[] {
  return [...markdownRenderCalls];
}

export function getSettingNames(): string[] {
  return [...settingNames];
}

export function getSettingDescriptions(): string[] {
  return [...settingDescriptions];
}

export function getSettingClasses(): string[][] {
  return settingClasses.map((classes) => [...classes]);
}

export function getSettings(): Setting[] {
  return [...settings];
}

export function getNotices(): Array<{ message: string; timeout?: number }> {
  return notices.map((notice) => ({ ...notice }));
}

export function getOpenModals(): Modal[] {
  return [...openModals];
}

export function getOpenedMenus(): Menu[] {
  return [...openedMenus];
}

export function resetObsidianMocks(): void {
  openModals.length = 0;
  openedMenus.length = 0;
  requestUrlMock = null;
  language = "en";
  buttonComponents.length = 0;
  textComponents.length = 0;
  toggleComponents.length = 0;
  dropdownComponents.length = 0;
  progressBarComponents.length = 0;
  extraButtonComponents.length = 0;
  createdElementTexts.length = 0;
  createdElements.length = 0;
  markdownRenderCalls.length = 0;
  settingNames.length = 0;
  settingDescriptions.length = 0;
  settingClasses.length = 0;
  settings.length = 0;
  notices.length = 0;
}

export async function requestUrl(input: unknown): Promise<unknown> {
  if (!requestUrlMock) {
    throw new Error("requestUrl mock is not configured");
  }

  return await requestUrlMock(input);
}
