// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { Connector } from "./contract.js";
import { type ConnectorID, connectors } from "./registry.js";

/** The connectors as the rest of the app reads them: the list (generated into `registry.ts` from
 * each connector's own file), their ids in order, and each by its id. */
export { type ConnectorID, connectors };

export const connectorIDs: readonly ConnectorID[] = connectors.map((connector) => connector.id);

export function isConnectorID(name: unknown): name is ConnectorID {
  return typeof name === "string" && (connectorIDs as readonly string[]).includes(name);
}

export const connectorByID = Object.fromEntries(connectors.map((connector) => [connector.id, connector])) as Record<ConnectorID, Connector>;

/** Whether `name` is a connector with a switch in Settings and the welcome wizard: every one but
 * TabMail Voice's own (`Connector.alwaysOn`). */
export function isSwitchableConnectorID(name: unknown): name is ConnectorID {
  return isConnectorID(name) && connectorByID[name].alwaysOn !== true;
}

/** Only advertise tools whose service implementation exists on this platform. */
export function connectorsForPlatform(platform: string): readonly Connector[] {
  return connectors.filter((connector) => connector.platforms.some((supported) => supported === platform));
}
