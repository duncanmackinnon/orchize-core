import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AgentPortAllocator } from "./agent-port-allocator.js";

describe("AgentPortAllocator: Multi-Agent Environment Port Isolation", () => {
  let allocator: AgentPortAllocator;

  beforeEach(() => {
    allocator = new AgentPortAllocator(44150, 44160);
  });

  it("allocates distinct, non-colliding ports for concurrent agents", async () => {
    const agent1Lease = await allocator.allocatePort("agent-code-1", "task-100", "vite_dev_server");
    const agent2Lease = await allocator.allocatePort("agent-finance-1", "task-100", "flask_api");

    assert.notEqual(agent1Lease.port, agent2Lease.port, "Concurrent agents must not receive identical ports");
    assert.equal(agent1Lease.envVars.PORT, String(agent1Lease.port));
    assert.equal(agent2Lease.envVars.PORT, String(agent2Lease.port));
    assert.equal(agent1Lease.envVars.DEV_SERVER_PORT, String(agent1Lease.port));

    assert.equal(allocator.listActiveLeases().length, 2);
  });

  it("is idempotent for repeated allocations by the same agent", async () => {
    const lease1 = await allocator.allocatePort("agent-eval-1", "task-200");
    const lease2 = await allocator.allocatePort("agent-eval-1", "task-200");

    assert.equal(lease1.port, lease2.port);
  });

  it("releases port leases when agent terminates and recycles the port", async () => {
    const miniAllocator = new AgentPortAllocator(44190, 44190); // Only 1 port available
    const lease = await miniAllocator.allocatePort("agent-temp-1", "task-300");
    assert.equal(lease.port, 44190);

    // Second agent allocation should fail because port range is exhausted
    await assert.rejects(
      async () => {
        await miniAllocator.allocatePort("agent-temp-2", "task-300");
      },
      /No available ports in range/
    );

    // Release port from agent 1
    const released = miniAllocator.releasePort("agent-temp-1");
    assert.equal(released, true);

    // Now agent 2 can allocate it
    const newLease = await miniAllocator.allocatePort("agent-temp-2", "task-300");
    assert.equal(newLease.port, 44190);
    assert.equal(newLease.agentId, "agent-temp-2");
  });
});
