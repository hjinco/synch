export class DeviceFileRulesChangedError extends Error {
  constructor() {
    super("Device file rules changed during sync.");
    this.name = "DeviceFileRulesChangedError";
  }
}
