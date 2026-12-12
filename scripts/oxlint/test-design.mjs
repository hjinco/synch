import { binding, unwrap } from "./ast.mjs";
import noCallThroughMockHistory from "./no-call-through-mock-history.mjs";
import noObjectCastForTestAccess from "./no-object-cast-for-test-access.mjs";
import noDirectStubAssertion from "./no-direct-stub-assertion.mjs";
import noFocusedFixtureTest from "./no-focused-fixture-test.mjs";
import noInternalImportsInE2e from "./no-internal-imports-in-e2e.mjs";
import noPrototypeSpyInAcceptanceTests from "./no-prototype-spy-in-acceptance-tests.mjs";
import noSleepBeforeAssertion from "./no-sleep-before-assertion.mjs";

function hasProperty(node, name) {
  return node?.type === "MemberExpression" && (
    node.computed ? node.property.value === name : node.property.name === name
  );
}

function isMockContexts(node) {
  return hasProperty(node, "contexts") && hasProperty(node.object, "mock");
}

function readsReceiver(node) {
  node = unwrap(node);
  if (node?.type === "MemberExpression") return node.computed && isMockContexts(node.object);
  return node?.type === "CallExpression" && hasProperty(node.callee, "at") && isMockContexts(node.callee.object);
}

const noSpyReceiverCall = {
  meta: {
    messages: {
      receiverCall: "Drive this behavior through the public API or a test fixture. Calling a method on a spy's recorded receiver ties the test to its caller.",
    },
  },
  create(context) {
    function isReceiverVariable(node) {
      if (node.type !== "Identifier") return false;
      const variable = binding(context, node);
      const definition = variable?.defs[0];
      return definition?.type === "Variable" && definition.node.id.type === "Identifier" &&
        readsReceiver(definition.node.init) && !variable.references.some(ref => ref.isWrite() && !ref.init);
    }

    return {
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== "MemberExpression") return;
        const object = unwrap(callee.object);
        if (readsReceiver(object) || isReceiverVariable(object)) {
          context.report({ node: callee, messageId: "receiverCall" });
        }
      },
    };
  },
};

export default {
  meta: { name: "test-design" },
  rules: {
    "no-call-through-mock-history": noCallThroughMockHistory,
    "no-object-cast-for-test-access": noObjectCastForTestAccess,
    "no-spy-receiver-call": noSpyReceiverCall,
    "no-direct-stub-assertion": noDirectStubAssertion,
    "no-focused-fixture-test": noFocusedFixtureTest,
    "no-internal-imports-in-e2e": noInternalImportsInE2e,
    "no-prototype-spy-in-acceptance-tests": noPrototypeSpyInAcceptanceTests,
    "no-sleep-before-assertion": noSleepBeforeAssertion,
  },
};
