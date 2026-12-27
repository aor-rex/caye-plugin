import type { ActionInput, Context, Value } from "./caye.ts"
import { LIST_PROFILES_ACTION_ID, SELECT_PROFILE_ACTION_ID } from "./constants.ts"
import { unavailable } from "./errors.ts"
import {
  chooseProfile,
  MAX_PROFILE_INDEX,
  MIN_PROFILE_INDEX,
  normalizeConnectionId,
  readProfileState,
  type ProfileState,
} from "./profiles.ts"

const MISSING_CONNECTION_MESSAGE =
  "Open the Nuvio profiles card on a Nuvio Bridge connection page to choose a profile."

/** Wraps the card state as a strict Value; the connection page decodes it for display. */
export function profileStateValue(state: ProfileState): Value {
  const object: Record<string, Value> = {
    loaded: { kind: "boolean", boolean: state.loaded },
    profiles: {
      kind: "list",
      list: state.profiles.map((profile) => ({
        kind: "object",
        object: {
          index: { kind: "number", number: profile.index },
          name: { kind: "text", text: profile.name },
        },
      })),
    },
    activeIndex:
      state.activeIndex === null ? { kind: "empty" } : { kind: "number", number: state.activeIndex },
  }
  if (state.error) object.error = { kind: "text", text: state.error }
  return { kind: "object", object }
}

function inputObject(input: ActionInput | null | undefined): Record<string, Value> {
  const value = input?.input
  if (!value || value.kind !== "object" || !value.object || typeof value.object !== "object") return {}
  return value.object as Record<string, Value>
}

/** Reads the connection ID the surface or form put in the action input. */
export function connectionIdFromInput(input: ActionInput | null | undefined): string | null {
  const field = inputObject(input).connectionId
  if (!field || field.kind !== "text") return null
  return normalizeConnectionId(field.text)
}

function profileIndexFromInput(input: ActionInput | null | undefined): number | null {
  const field = inputObject(input).profileIndex
  let numeric = NaN
  if (field?.kind === "number") numeric = field.number
  else if (field?.kind === "text" && /^\d+$/.test(field.text.trim())) numeric = Number(field.text.trim())
  return Number.isInteger(numeric) ? numeric : null
}

function missingConnectionState(): ProfileState {
  return { profiles: [], activeIndex: null, loaded: false, error: MISSING_CONNECTION_MESSAGE }
}

/**
 * `com.aorrex.nuviobridge:profiles`
 *
 * Returns the cached Nuvio profile list for one connection so the connection
 * page can show real profile names and numbers. No network or secrets are used.
 */
export async function listProfiles(_context: Context | null, input: ActionInput | null): Promise<Value> {
  const connectionId = connectionIdFromInput(input)
  if (connectionId === null) return profileStateValue(missingConnectionState())
  return profileStateValue(await readProfileState(connectionId))
}

/**
 * `com.aorrex.nuviobridge:select-profile`
 *
 * Saves the profile chosen on the connection page in a personal record keyed by
 * the connection ID. Tracker calls read that record; no connection secret is needed.
 */
export async function selectProfile(_context: Context | null, input: ActionInput | null): Promise<Value> {
  const connectionId = connectionIdFromInput(input)
  if (connectionId === null) return profileStateValue(missingConnectionState())
  const profileIndex = profileIndexFromInput(input)
  if (profileIndex === null || profileIndex < MIN_PROFILE_INDEX || profileIndex > MAX_PROFILE_INDEX) {
    return profileStateValue({
      ...(await readProfileState(connectionId)),
      error: `Choose a Nuvio profile by number from ${MIN_PROFILE_INDEX} to ${MAX_PROFILE_INDEX}.`,
    })
  }
  return profileStateValue(await chooseProfile(connectionId, profileIndex))
}

export async function runAction(context: Context | null, input: ActionInput | null): Promise<Value> {
  const actionId = typeof input?.actionId === "string" ? input.actionId : ""
  if (actionId === LIST_PROFILES_ACTION_ID) return listProfiles(context, input)
  if (actionId === SELECT_PROFILE_ACTION_ID) return selectProfile(context, input)
  // `caye package test` calls every declared method once without a real action ID.
  if (!actionId) return { kind: "empty" }
  throw unavailable(`Unknown Nuvio Bridge action: ${actionId}.`)
}
