import {
  PortUnwired, type CodeHostFacetSource, type CognitionFacetSource, type CompositionSource, type CustodyWatcher, type EntitlementReader,
  type MemberActSource, type PairingConveyor, type Ports, type PresencePublisher, type RunAddressSource, type SeatConveyanceSource, type SeatObserver,
  type TaskCustody, type UsageAttestor,
} from "../ports.ts";

abstract class UnwiredPort {
  abstract readonly portName: string;

  refuse(): never {
    throw new PortUnwired(this.portName);
  }
}

export class UnwiredEntitlementReader extends UnwiredPort implements EntitlementReader {
  readonly portName = "EntitlementReader";
  async approvedAllocations() { return this.refuse(); }
  async withdrawnPrincipals() { return this.refuse(); }
}
export class UnwiredMemberActSource extends UnwiredPort implements MemberActSource {
  readonly portName = "MemberActSource";
  async pending() { return this.refuse(); }
  async acknowledge() { return this.refuse(); }
}
export class UnwiredCompositionSource extends UnwiredPort implements CompositionSource {
  readonly portName = "CompositionSource";
  async current() { return this.refuse(); }
}
export class UnwiredTaskCustody extends UnwiredPort implements TaskCustody {
  readonly portName = "TaskCustody";
  async listSpans() { return this.refuse(); }
  async openAndDispatch() { return this.refuse(); }
  async suspend() { return this.refuse(); }
  async renewAndResume() { return this.refuse(); }
  async resume() { return this.refuse(); }
  async retire() { return this.refuse(); }
}
export class UnwiredRunAddressSource extends UnwiredPort implements RunAddressSource {
  readonly portName = "RunAddressSource";
  async laneAddress() { return this.refuse(); }
}
export class UnwiredCustodyWatcher extends UnwiredPort implements CustodyWatcher {
  readonly portName = "CustodyWatcher";
  async retireSignals() { return this.refuse(); }
}
export class UnwiredPresencePublisher extends UnwiredPort implements PresencePublisher {
  readonly portName = "PresencePublisher";
  async publish() { return this.refuse(); }
}
export class UnwiredPairingConveyor extends UnwiredPort implements PairingConveyor {
  readonly portName = "PairingConveyor";
  async deliver() { return this.refuse(); }
}
export class UnwiredUsageAttestor extends UnwiredPort implements UsageAttestor {
  readonly portName = "UsageAttestor";
  async attest() { return this.refuse(); }
}

export class UnwiredCodeHostFacetSource extends UnwiredPort implements CodeHostFacetSource {
  readonly portName = "CodeHostFacetSource";
  async fetch() { return this.refuse(); }
}

export class UnwiredCognitionFacetSource extends UnwiredPort implements CognitionFacetSource {
  readonly portName = "CognitionFacetSource";
  async fetch() { return this.refuse(); }
}

export class UnwiredSeatConveyanceSource extends UnwiredPort implements SeatConveyanceSource {
  readonly portName = "SeatConveyanceSource";
  async pending() { return this.refuse(); }
}

export class UnwiredSeatObserver extends UnwiredPort implements SeatObserver {
  readonly portName = "SeatObserver";
  async observe() { return this.refuse(); }
}

export type PlatformPorts = Pick<Ports,
  "entitlement" | "acts" | "composition" | "tasks" | "runAddresses" | "custody" | "presence" | "pairing" | "usage" | "codeHost" |
  "cognition" | "seats" | "seatObserver">;

export function unwiredPlatformPorts(): PlatformPorts {
  return {
    entitlement: new UnwiredEntitlementReader(),
    acts: new UnwiredMemberActSource(),
    composition: new UnwiredCompositionSource(),
    tasks: new UnwiredTaskCustody(),
    runAddresses: new UnwiredRunAddressSource(),
    custody: new UnwiredCustodyWatcher(),
    presence: new UnwiredPresencePublisher(),
    pairing: new UnwiredPairingConveyor(),
    usage: new UnwiredUsageAttestor(),
    codeHost: new UnwiredCodeHostFacetSource(),
    cognition: new UnwiredCognitionFacetSource(),
    seats: new UnwiredSeatConveyanceSource(),
    seatObserver: new UnwiredSeatObserver(),
  };
}

export function assertPortsWired(ports: PlatformPorts): void {
  const unwired = Object.values(ports).flatMap(port => port instanceof UnwiredPort ? [port.portName] : []);
  if (unwired.length) throw new PortUnwired(unwired);
}
