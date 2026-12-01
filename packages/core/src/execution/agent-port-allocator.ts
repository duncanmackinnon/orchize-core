import { createServer } from "node:net";

export interface PortLease {
  port: number;
  agentId: string;
  taskId: string;
  purpose: string;
  allocatedAt: string;
  envVars: Record<string, string>;
}

export class AgentPortAllocator {
  private static instance: AgentPortAllocator;
  private readonly startPort: number;
  private readonly endPort: number;
  private readonly leases = new Map<number, PortLease>();
  private readonly agentToPort = new Map<string, number>();

  constructor(startPort = 44100, endPort = 44999) {
    if (startPort > endPort || startPort < 1024 || endPort > 65535) {
      throw new Error(`Invalid port range: ${startPort}-${endPort}`);
    }
    this.startPort = startPort;
    this.endPort = endPort;
  }

  static getInstance(): AgentPortAllocator {
    if (!AgentPortAllocator.instance) {
      AgentPortAllocator.instance = new AgentPortAllocator();
    }
    return AgentPortAllocator.instance;
  }

  /**
   * Allocates an exclusive, non-colliding port for an agent execution environment.
   */
  async allocatePort(
    agentId: string,
    taskId: string,
    purpose = "agent_preview_server"
  ): Promise<PortLease> {
    if (!agentId || !taskId) {
      throw new Error("agentId and taskId are required for port allocation.");
    }

    // If this agent already holds an active lease, return it idempotently
    const existingPort = this.agentToPort.get(agentId);
    if (existingPort !== undefined) {
      const lease = this.leases.get(existingPort);
      if (lease) return lease;
    }

    // Search port range for an available, non-allocated port
    for (let port = this.startPort; port <= this.endPort; port++) {
      if (this.leases.has(port)) continue;

      const isFree = await this.isPortAvailableOnHost(port);
      if (isFree) {
        const lease: PortLease = {
          port,
          agentId,
          taskId,
          purpose,
          allocatedAt: new Date().toISOString(),
          envVars: {
            PORT: String(port),
            DEV_SERVER_PORT: String(port),
            PREVIEW_PORT: String(port),
            AGENT_PORT: String(port)
          }
        };
        this.leases.set(port, lease);
        this.agentToPort.set(agentId, port);
        return lease;
      }
    }

    throw new Error(
      `No available ports in range ${this.startPort}-${this.endPort} for agent ${agentId}.`
    );
  }

  /**
   * Releases port lease when agent completes, crashes, or is cancelled.
   */
  releasePort(agentId: string): boolean {
    const port = this.agentToPort.get(agentId);
    if (port === undefined) return false;

    this.leases.delete(port);
    this.agentToPort.delete(agentId);
    return true;
  }

  getLease(agentId: string): PortLease | undefined {
    const port = this.agentToPort.get(agentId);
    return port !== undefined ? this.leases.get(port) : undefined;
  }

  listActiveLeases(): PortLease[] {
    return Array.from(this.leases.values());
  }

  clear(): void {
    this.leases.clear();
    this.agentToPort.clear();
  }

  private isPortAvailableOnHost(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = createServer();
      server.once("error", () => {
        resolve(false);
      });
      server.once("listening", () => {
        server.close(() => resolve(true));
      });
      server.listen(port, "127.0.0.1");
    });
  }
}
