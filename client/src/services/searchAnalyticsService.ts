
import {
  collection,
  doc,
  getCountFromServer,
  getDocs,
  limit as firestoreLimit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  Timestamp,
  where,
  type DocumentData,
  type QueryDocumentSnapshot,
} from "firebase/firestore";

import { db } from "@/lib/firebase";

import type {
  TrendingSearch,
  ZeroResultQuery,
} from "@shared/schema";

// ============================================================
// CONFIGURATION
// ============================================================

const ANALYTICS_COLLECTION = "searchAnalytics";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_TRENDING_LIMIT = 10;
const DEFAULT_ZERO_RESULT_LIMIT = 20;
const DEFAULT_PAGE_SIZE = 50;

const MAX_SEARCH_LENGTH = 100;
const MAX_ANALYTICS_PAGE_SIZE = 100;
const MAX_TRENDING_CANDIDATES = 500;
const MAX_ZERO_RESULT_CANDIDATES = 500;

// ============================================================
// TYPES
// ============================================================

export interface SearchAnalyticsEntry {
  query: string;
  count: number;
  resultsCount: number;
  hasResults: boolean;
  lastSearched: Timestamp | null;
}

export interface SearchAnalyticsSummary {
  totalUnique: number;
  todayCount: number;
  zeroResultRate: number;
  topTrending: TrendingSearch[];
}

export interface SearchAnalyticsPage {
  entries: SearchAnalyticsEntry[];
  nextCursor: QueryDocumentSnapshot<DocumentData> | null;
}

// ============================================================
// HELPERS
// ============================================================

/**
 * Normalize search queries to avoid duplicate analytics entries.
 *
 * Examples:
 * "  SMART   WATCH "
 * "smart watch"
 *
 * Both become:
 * "smart watch"
 */
function normalizeSearchQuery(rawQuery: string): string {
  if (typeof rawQuery !== "string") {
    return "";
  }

  return rawQuery
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Avoid storing obvious personal information as search analytics.
 */
function containsSensitiveInput(value: string): boolean {
  const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;

  return emailPattern.test(value);
}

/**
 * Generate a collision-resistant, deterministic Firestore document ID.
 *
 * Requires a secure browser context (HTTPS or localhost).
 */
async function createSearchDocumentId(value: string): Promise<string> {
  const encoder = new TextEncoder();

  const data = encoder.encode(value);

  const hashBuffer = await globalThis.crypto.subtle.digest(
    "SHA-256",
    data
  );

  const hashArray = Array.from(new Uint8Array(hashBuffer));

  return hashArray
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Validate analytics limits.
 */
function normalizeLimit(
  value: number,
  fallback: number,
  maximum: number
): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }

  return Math.min(
    Math.max(Math.floor(value), 1),
    maximum
  );
}

/**
 * Convert Firestore data safely.
 */
function toAnalyticsEntry(
  data: DocumentData
): SearchAnalyticsEntry {
  return {
    query: typeof data.query === "string" ? data.query : "",
    count: typeof data.count === "number" ? data.count : 0,
    resultsCount:
      typeof data.resultsCount === "number"
        ? data.resultsCount
        : 0,
    hasResults: data.hasResults === true,
    lastSearched:
      data.lastSearched instanceof Timestamp
        ? data.lastSearched
        : null,
  };
}

/**
 * Log errors without breaking customer search.
 */
function reportAnalyticsError(
  operation: string,
  error: unknown
): void {
  if (import.meta.env.DEV) {
    console.error(
      `[Search Analytics] ${operation} failed:`,
      error
    );
  }
}

// ============================================================
// 1. LOG SEARCH
// ============================================================

/**
 * Record a customer search.
 *
 * Uses a Firestore transaction to prevent race conditions
 * when multiple users search for the same term simultaneously.
 *
 * This function intentionally does not throw errors into
 * the customer-facing search experience.
 */
export async function logSearch(
  rawQuery: string,
  resultsCount: number
): Promise<void> {
  try {
    const normalizedQuery = normalizeSearchQuery(rawQuery);

    // Ignore invalid or excessively long queries.
    if (
      normalizedQuery.length < 2 ||
      normalizedQuery.length > MAX_SEARCH_LENGTH
    ) {
      return;
    }

    // Avoid recording obvious personal information.
    if (containsSensitiveInput(normalizedQuery)) {
      return;
    }

    const safeResultsCount =
      Number.isFinite(resultsCount)
        ? Math.max(0, Math.floor(resultsCount))
        : 0;

    const hasResults = safeResultsCount > 0;

    const documentId = await createSearchDocumentId(
      normalizedQuery
    );

    const docRef = doc(
      db,
      ANALYTICS_COLLECTION,
      documentId
    );

    await runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(docRef);

      if (snapshot.exists()) {
        transaction.update(docRef, {
          count: (snapshot.data().count ?? 0) + 1,
          lastSearched: serverTimestamp(),
          resultsCount: safeResultsCount,
          hasResults,
        });
      } else {
        transaction.set(docRef, {
          query: normalizedQuery,
          count: 1,
          lastSearched: serverTimestamp(),
          resultsCount: safeResultsCount,
          hasResults,
        });
      }
    });
  } catch (error) {
    reportAnalyticsError("logSearch", error);
  }
}

// ============================================================
// 2. GET TRENDING SEARCHES
// ============================================================

/**
 * Get popular searches from the last seven days.
 *
 * Fetches recently searched documents, then ranks them
 * by search count.
 *
 * The candidate limit keeps reads bounded.
 */
export async function getTrendingSearches(
  limitCount: number = DEFAULT_TRENDING_LIMIT
): Promise<TrendingSearch[]> {
  try {
    const safeLimit = normalizeLimit(
      limitCount,
      DEFAULT_TRENDING_LIMIT,
      100
    );

    const sevenDaysAgo = Timestamp.fromMillis(
      Date.now() - SEVEN_DAYS_MS
    );

    const analyticsQuery = query(
      collection(db, ANALYTICS_COLLECTION),
      where("lastSearched", ">=", sevenDaysAgo),
      orderBy("lastSearched", "desc"),
      firestoreLimit(MAX_TRENDING_CANDIDATES)
    );

    const snapshot = await getDocs(analyticsQuery);

    return snapshot.docs
      .map((document) => toAnalyticsEntry(document.data()))
      .filter(
        (entry) =>
          entry.hasResults &&
          entry.query.length > 0 &&
          entry.lastSearched !== null &&
          entry.lastSearched.toMillis() >=
            sevenDaysAgo.toMillis()
      )
      .sort((a, b) => b.count - a.count)
      .slice(0, safeLimit)
      .map((entry) => ({
        query: entry.query,
        count: entry.count,
      }));
  } catch (error) {
    reportAnalyticsError("getTrendingSearches", error);
    return [];
  }
}

// ============================================================
// 3. GET ZERO-RESULT SEARCHES
// ============================================================

/**
 * Get customer searches that returned no products.
 *
 * Useful for identifying missing products and improving
 * the PakCart product catalogue.
 */
export async function getZeroResultQueries(
  limitCount: number = DEFAULT_ZERO_RESULT_LIMIT
): Promise<ZeroResultQuery[]> {
  try {
    const safeLimit = normalizeLimit(
      limitCount,
      DEFAULT_ZERO_RESULT_LIMIT,
      100
    );

    const analyticsQuery = query(
      collection(db, ANALYTICS_COLLECTION),
      where("hasResults", "==", false),
      firestoreLimit(MAX_ZERO_RESULT_CANDIDATES)
    );

    const snapshot = await getDocs(analyticsQuery);

    return snapshot.docs
      .map((document) => toAnalyticsEntry(document.data()))
      .filter((entry) => entry.query.length > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, safeLimit)
      .map((entry) => ({
        query: entry.query,
        count: entry.count,
        lastSearched: entry.lastSearched,
      }));
  } catch (error) {
    reportAnalyticsError("getZeroResultQueries", error);
    return [];
  }
}

// ============================================================
// 4. GET ANALYTICS SUMMARY
// ============================================================

/**
 * Get a lightweight analytics summary.
 *
 * Uses Firestore server-side count aggregations instead of
 * downloading the entire analytics collection.
 *
 * Note:
 * todayCount represents unique search terms searched today,
 * not the total number of individual search events.
 *
 * zeroResultRate represents the percentage of unique
 * recorded search terms that currently return no results.
 */
export async function getAnalyticsSummary(): Promise<SearchAnalyticsSummary> {
  const emptySummary: SearchAnalyticsSummary = {
    totalUnique: 0,
    todayCount: 0,
    zeroResultRate: 0,
    topTrending: [],
  };

  try {
    const analyticsCollection = collection(
      db,
      ANALYTICS_COLLECTION
    );

    const todayStart = new Date();

    todayStart.setHours(0, 0, 0, 0);

    const todayTimestamp = Timestamp.fromDate(todayStart);

    const todayQuery = query(
      analyticsCollection,
      where("lastSearched", ">=", todayTimestamp)
    );

    const zeroResultQuery = query(
      analyticsCollection,
      where("hasResults", "==", false)
    );

    const [
      totalSnapshot,
      todaySnapshot,
      zeroResultSnapshot,
      topTrending,
    ] = await Promise.all([
      getCountFromServer(analyticsCollection),
      getCountFromServer(todayQuery),
      getCountFromServer(zeroResultQuery),
      getTrendingSearches(5),
    ]);

    const totalUnique = totalSnapshot.data().count;

    const zeroResultCount =
      zeroResultSnapshot.data().count;

    const zeroResultRate =
      totalUnique > 0
        ? (zeroResultCount / totalUnique) * 100
        : 0;

    return {
      totalUnique,
      todayCount: todaySnapshot.data().count,
      zeroResultRate: Number(zeroResultRate.toFixed(2)),
      topTrending,
    };
  } catch (error) {
    reportAnalyticsError("getAnalyticsSummary", error);
    return emptySummary;
  }
}

// ============================================================
// 5. GET ALL ANALYTICS ENTRIES
// ============================================================

/**
 * Retrieve analytics entries with pagination.
 *
 * Avoids downloading hundreds or thousands of documents
 * in one request.
 */
export async function getAnalyticsPage(
  pageSize: number = DEFAULT_PAGE_SIZE,
  cursor?: QueryDocumentSnapshot<DocumentData> | null
): Promise<SearchAnalyticsPage> {
  try {
    const safePageSize = normalizeLimit(
      pageSize,
      DEFAULT_PAGE_SIZE,
      MAX_ANALYTICS_PAGE_SIZE
    );

    const constraints = [
      orderBy("count", "desc"),
      firestoreLimit(safePageSize + 1),
    ];

    const analyticsQuery = query(
      collection(db, ANALYTICS_COLLECTION),
      ...(cursor
        ? [
            startAfter(cursor),
            ...constraints,
          ]
        : constraints)
    );

    const snapshot = await getDocs(analyticsQuery);

    const hasMore = snapshot.docs.length > safePageSize;

    const pageDocuments = snapshot.docs.slice(
      0,
      safePageSize
    );

    const lastDocument =
      pageDocuments.length > 0
        ? pageDocuments[pageDocuments.length - 1]
        : null;

    return {
      entries: pageDocuments.map((document) =>
        toAnalyticsEntry(document.data())
      ),

      nextCursor: hasMore ? lastDocument : null,
    };
  } catch (error) {
    reportAnalyticsError("getAnalyticsPage", error);

    return {
      entries: [],
      nextCursor: null,
    };
  }
}

/**
 * Backward-compatible method for existing admin components.
 *
 * Returns the first 200 analytics entries.
 */
export async function getAllAnalyticsEntries(): Promise<
  SearchAnalyticsEntry[]
> {
  const result = await getAnalyticsPage(200);

  return result.entries;
}
