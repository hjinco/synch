declare module "workerd:unsafe" {
  const unsafe: {
    evict(stub: DurableObjectStub, options: { webSockets: "hibernate" }): Promise<void>;
  };
  export default unsafe;
}
