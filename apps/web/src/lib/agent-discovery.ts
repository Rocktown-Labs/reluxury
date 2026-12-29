import { createAuth } from "@reluxury/auth";
import {
  oAuthDiscoveryMetadata,
  oAuthProtectedResourceMetadata,
} from "better-auth/plugins";

/** OAuth metadata MCP clients fetch to find out how to sign in. */
export function protectedResourceMetadata(request: Request) {
  return oAuthProtectedResourceMetadata(createAuth())(request);
}

export function authorizationServerMetadata(request: Request) {
  return oAuthDiscoveryMetadata(createAuth())(request);
}
