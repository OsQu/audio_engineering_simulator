// The descriptor-driven props every faceplate takes, bound to one device instance and the session's param,
// config and readout lanes. The studio, the bench and the focus surface all build them here, so a new lane
// or a changed descriptor field reaches every copy of a face at once.

import type { DeviceDescriptor } from "./catalog";
import type { DeviceUiProps } from "./device-ui";
import type { SceneSession } from "./session.svelte";

/** The session's lanes a faceplate reads and writes. */
export type FaceplateSession = Pick<
  SceneSession,
  "paramValue" | "readingFor" | "onParamInput" | "configValue" | "onConfigInput"
>;

/** The faceplate props of `device`. `desc` is its instance descriptor (`session.descriptorOf`), not its
 *  type's: a configured device can have more ports and params than its type. */
export function faceplateProps(session: FaceplateSession, device: string, desc: DeviceDescriptor) {
  return {
    device,
    typeId: desc.typeId,
    name: desc.name,
    params: desc.params,
    ports: desc.ports,
    readouts: desc.readouts,
    configs: desc.configs,
    matrix: desc.matrix,
    recorder: desc.recorder,
    valueFor: (id) => session.paramValue(device, desc, id),
    readingFor: (id) => session.readingFor(device, id),
    onParam: (p, v) => session.onParamInput(device, p, v),
    configFor: (key) => session.configValue(device, desc, key),
    onConfig: (key, v) => session.onConfigInput(device, key, v),
  } satisfies DeviceUiProps;
}
