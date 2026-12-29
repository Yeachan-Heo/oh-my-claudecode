/**
 * Peer identity and trust for `omc a2a peers`. Each state dir holds one ed25519
 * key pair (identity.json) and a trust file (trust.json) that records every
 * peer as pending, accepted or revoked.
 *
 * Peers exchange cards, not keys: a card carries the name, the optional
 * address and the public key. The private key stays in identity.json (mode
 * 0600) and never enters a card.
 */
import { z } from 'zod';
declare const cardSchema: z.ZodObject<{
    name: z.ZodString;
    address: z.ZodOptional<z.ZodString>;
    publicKey: z.ZodString;
    /** X25519 key of the protected channel (OMC_A2A_GUARD=1); absent on a card made without it. */
    channelKey: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    name: string;
    publicKey: string;
    address?: string | undefined;
    channelKey?: string | undefined;
}, {
    name: string;
    publicKey: string;
    address?: string | undefined;
    channelKey?: string | undefined;
}>;
export type PeerCard = z.infer<typeof cardSchema>;
declare const identitySchema: z.ZodObject<{
    name: z.ZodString;
    address: z.ZodOptional<z.ZodString>;
    publicKey: z.ZodString;
    /** X25519 key of the protected channel (OMC_A2A_GUARD=1); absent on a card made without it. */
    channelKey: z.ZodOptional<z.ZodString>;
} & {
    privateKey: z.ZodString;
}, "strict", z.ZodTypeAny, {
    name: string;
    privateKey: string;
    publicKey: string;
    address?: string | undefined;
    channelKey?: string | undefined;
}, {
    name: string;
    privateKey: string;
    publicKey: string;
    address?: string | undefined;
    channelKey?: string | undefined;
}>;
export type Identity = z.infer<typeof identitySchema>;
export declare const PEER_STATUSES: readonly ["pending", "accepted", "revoked"];
export type PeerStatus = (typeof PEER_STATUSES)[number];
declare const trustSchema: z.ZodObject<{
    peers: z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        address: z.ZodOptional<z.ZodString>;
        publicKey: z.ZodString;
        /** X25519 key of the protected channel (OMC_A2A_GUARD=1); absent on a card made without it. */
        channelKey: z.ZodOptional<z.ZodString>;
    } & {
        status: z.ZodEnum<["pending", "accepted", "revoked"]>;
    }, "strict", z.ZodTypeAny, {
        name: string;
        status: "pending" | "accepted" | "revoked";
        publicKey: string;
        address?: string | undefined;
        channelKey?: string | undefined;
    }, {
        name: string;
        status: "pending" | "accepted" | "revoked";
        publicKey: string;
        address?: string | undefined;
        channelKey?: string | undefined;
    }>, "many">;
}, "strict", z.ZodTypeAny, {
    peers: {
        name: string;
        status: "pending" | "accepted" | "revoked";
        publicKey: string;
        address?: string | undefined;
        channelKey?: string | undefined;
    }[];
}, {
    peers: {
        name: string;
        status: "pending" | "accepted" | "revoked";
        publicKey: string;
        address?: string | undefined;
        channelKey?: string | undefined;
    }[];
}>;
export type TrustStore = z.infer<typeof trustSchema>;
export type TrustedPeer = TrustStore['peers'][number];
export declare function identityFile(stateDir: string): string;
export declare function trustFile(stateDir: string): string;
/** A default identity name from the key, so two instances without --name never share one. */
export declare function defaultIdentityName(publicKey: string): string;
/** Encodes the public fields of an identity or peer as `omc-a2a://<base64 JSON>`. */
export declare function encodeCard(card: object): string;
/** Validates a card object. Unknown fields are refused, so a card can never smuggle a private key in. */
export declare function parseCard(json: unknown): PeerCard;
/** Parses and validates a card. */
export declare function decodeCard(text: string): PeerCard;
export declare function cardOf(identity: Identity, channelKey?: string): PeerCard;
export declare function readIdentity(stateDir: string): Identity | undefined;
export declare function createIdentity(stateDir: string, fields: {
    name?: string;
    address?: string;
}): Identity;
export declare function readTrust(stateDir: string): TrustStore;
export declare function writeTrust(stateDir: string, store: TrustStore): void;
/**
 * Adds a card as a pending peer. A peer may not reuse this identity's key or name, or another peer's name or key.
 * A card of a known peer with the same key that brings a channel key the peer did not have, or a different one, sets that key
 * and returns the peer to pending: the owner accepts it again, and the fingerprint is compared again.
 */
export declare function addPendingPeer(store: TrustStore, card: PeerCard, identity: Identity): TrustStore;
export declare function setPeerStatus(store: TrustStore, name: string, status: PeerStatus): TrustStore;
export {};
