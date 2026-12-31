
import {
  collection,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from "firebase/firestore";

import { db } from "@/lib/firebase";

import type {
  SearchResult,
  SearchOptions,
  Suggestion,
  SmartSuggestion,
} from "@shared/schema";

import { getTrendingSearches } from "@/services/searchAnalyticsService";

// ============================================================
// CONFIGURATION
// ============================================================

const SEARCH_INDEX_COLLECTION = "searchIndex";
const CATEGORIES_COLLECTION = "categories";

const RECENT_SEARCHES_KEY = "pakCart_recentSearches";

const MAX_RECENT_SEARCHES = 5;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

const MAX_QUERY_LENGTH = 100;
const MAX_SUGGESTION_RESULTS = 30;
const MAX_SMART_RESULTS = 8;
const MAX_CATEGORY_RESULTS = 100;

const MIN_QUERY_LENGTH = 2;

// ============================================================
// TYPES
// ============================================================

interface RawIndexEntry {
  productId: string;
  name: string;
  nameLower: string;
  nameTokens: string[];

  categoryName: string;
  categorySlug: string;
  parentCategoryName: string;

  price: number;
  primaryImage: string;
  slug: string;

  labels: string[];

  inStock: boolean;
  active: boolean;

  rating: number;
  reviewCount: number;
  searchScore: number;
}

export interface PagedSearchResult {
  results: SearchResult[];
  cursor: QueryDocumentSnapshot<DocumentData> | null;
}

interface ScoredProduct {
  result: SearchResult;
  score: number;
}

interface CategorySuggestion {
  text: string;
  type: "category";
  slug: string;
}

// ============================================================
// TEXT NORMALIZATION
// ============================================================

/**
 * Normalize search input consistently.
 *
 * Examples:
 * "  SMART-WATCH " -> "smart watch"
 * "Café" -> "cafe"
 *
 * Unicode letters and numbers are preserved.
 */
export function normalizeSearchQuery(raw: string): string {
  if (typeof raw !== "string") {
    return "";
  }

  return raw
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_QUERY_LENGTH);
}

/**
 * Split normalized input into search words.
 */
function getQueryWords(value: string): string[] {
  return value
    .split(/\s+/)
    .filter((word) => word.length >= MIN_QUERY_LENGTH);
}

/**
 * Select the longest word as the Firestore search anchor.
 *
 * This reduces unnecessary candidate documents.
 */
function getLongestWord(words: string[]): string {
  return words.reduce(
    (longest, current) =>
      current.length > longest.length
        ? current
        : longest,
    ""
  );
}

// ============================================================
// QUERY VARIANTS
// ============================================================

/**
 * Generate basic singular/plural variants.
 *
 * Firestore array-contains-any supports at most
 * 10 comparison values.
 */
function buildWordVariants(word: string): string[] {
  if (!word) return [];

  const variants = new Set<string>([word]);

  if (word.length > 3 && word.endsWith("ies")) {
    variants.add(word.slice(0, -3) + "y");
  }

  if (word.length > 3 && word.endsWith("es")) {
    variants.add(word.slice(0, -2));
  }

  if (word.length > 2 && word.endsWith("s")) {
    variants.add(word.slice(0, -1));
  }

  if (!word.endsWith("s")) {
    variants.add(word + "s");

    if (
      word.endsWith("ch") ||
      word.endsWith("sh") ||
      word.endsWith("x") ||
      word.endsWith("s")
    ) {
      variants.add(word + "es");
    }
  }

  return Array.from(variants).slice(0, 10);
}

// ============================================================
// DATA VALIDATION
// ============================================================

function isValidIndexEntry(
  data: DocumentData
): data is RawIndexEntry {
  return (
    typeof data.productId === "string" &&
    typeof data.name === "string" &&
    typeof data.slug === "string" &&
    Array.isArray(data.nameTokens) &&
    data.nameTokens.every(
      (token: unknown) => typeof token === "string"
    ) &&
    typeof data.price === "number" &&
    Number.isFinite(data.price) &&
    typeof data.active === "boolean"
  );
}

function normalizeNumber(
  value: unknown,
  fallback = 0
): number {
  const number = Number(value);

  return Number.isFinite(number) ? number : fallback;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value.filter(
    (item): item is string =>
      typeof item === "string"
  );
}

function normalizePageSize(value?: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_PAGE_SIZE;
  }

  return Math.min(
    Math.max(Math.floor(value!), 1),
    MAX_PAGE_SIZE
  );
}

// ============================================================
// MATCHING AND RELEVANCE
// ============================================================

/**
 * Count how many query words match indexed tokens.
 *
 * Every query word must match for a full product result.
 */
function countMatchedKeywords(
  nameTokens: string[],
  queryWords: string[]
): number {
  return queryWords.filter((word) =>
    nameTokens.some(
      (token) =>
        token === word ||
        token.startsWith(word)
    )
  ).length;
}

/**
 * Check whether every search word exists in the index.
 */
function matchesAllQueryWords(
  nameTokens: string[],
  queryWords: string[]
): boolean {
  return (
    queryWords.length > 0 &&
    countMatchedKeywords(nameTokens, queryWords) ===
      queryWords.length
  );
}

/**
 * Calculate a query-specific relevance score.
 *
 * This is returned as metadata. Firestore's server-side
 * ordering remains authoritative for pagination.
 */
function computeRelevanceScore(
  entry: RawIndexEntry,
  queryLower: string,
  queryWords: string[]
): number {
  let score = normalizeNumber(entry.searchScore);

  const name = normalizeSearchQuery(entry.name);

  if (name === queryLower) {
    score += 1000;
  } else if (name.startsWith(queryLower)) {
    score += 500;
  } else if (name.includes(queryLower)) {
    score += 250;
  }

  const matchedWords = countMatchedKeywords(
    entry.nameTokens,
    queryWords
  );

  score += matchedWords * 30;

  if (entry.inStock) score += 10;

  if (
    Array.isArray(entry.labels) &&
    entry.labels.includes("Best Seller")
  ) {
    score += 5;
  }

  return score;
}

/**
 * Convert Firestore index data into the existing result schema.
 */
function toSearchResult(
  data: RawIndexEntry,
  queryLower: string,
  queryWords: string[]
): SearchResult {
  return {
    productId: data.productId,
    name: data.name,
    slug: data.slug,

    price: normalizeNumber(data.price),

    primaryImage:
      typeof data.primaryImage === "string"
        ? data.primaryImage
        : "",

    categoryName:
      typeof data.categoryName === "string"
        ? data.categoryName
        : "",

    categorySlug:
      typeof data.categorySlug === "string"
        ? data.categorySlug
        : "",

    rating: normalizeNumber(data.rating),

    reviewCount: normalizeNumber(data.reviewCount),

    labels: normalizeStringArray(data.labels),

    inStock: data.inStock === true,

    relevanceScore: computeRelevanceScore(
      data,
      queryLower,
      queryWords
    ),
  };
}

// ============================================================
// FIRESTORE SEARCH QUERY
// ============================================================

function getSearchOrder(
  sortBy: SearchOptions["sortBy"]
): QueryConstraint {
  switch (sortBy) {
    case "price_asc":
      return orderBy("price", "asc");

    case "price_desc":
      return orderBy("price", "desc");

    case "rating":
      return orderBy("rating", "desc");

    case "newest":
      // The current SearchIndexEntry schema does not
      // contain createdAt. Use searchScore as a fallback.
      return orderBy("searchScore", "desc");

    case "relevance":
    default:
      return orderBy("searchScore", "desc");
  }
}

// ============================================================
// 1. SEARCH PRODUCTS
// ============================================================

/**
 * Search products and return a simple result array.
 */
export async function searchProducts(
  rawQuery: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const result = await searchProductsPage(
    rawQuery,
    {
      ...options,
      pageSize: options.limit ?? DEFAULT_PAGE_SIZE,
    }
  );

  return result.results;
}

// ============================================================
// 2. PAGINATED PRODUCT SEARCH
// ============================================================

/**
 * Search products with reliable Firestore cursor pagination.
 *
 * IMPORTANT:
 * Results retain Firestore's query order.
 * Do not reorder the returned results in JavaScript,
 * otherwise the cursor will no longer represent that order.
 */
export async function searchProductsPage(
  rawQuery: string,
  options: SearchOptions & {
    cursor?: QueryDocumentSnapshot<DocumentData> | null;
    pageSize?: number;
  } = {}
): Promise<PagedSearchResult> {
  const {
    pageSize: requestedPageSize = DEFAULT_PAGE_SIZE,
    sortBy = "relevance",
    categorySlug,
    minPrice,
    maxPrice,
    inStockOnly = false,
    cursor = null,
  } = options;

  const pageSize = normalizePageSize(requestedPageSize);

  const queryLower = normalizeSearchQuery(rawQuery);

  if (queryLower.length < MIN_QUERY_LENGTH) {
    return {
      results: [],
      cursor: null,
    };
  }

  const queryWords = getQueryWords(queryLower);

  if (queryWords.length === 0) {
    return {
      results: [],
      cursor: null,
    };
  }

  const anchorWord = getLongestWord(queryWords);

  const anchorVariants = buildWordVariants(anchorWord);

  if (anchorVariants.length === 0) {
    return {
      results: [],
      cursor: null,
    };
  }

  const constraints: QueryConstraint[] = [
    where(
      "nameTokens",
      "array-contains-any",
      anchorVariants
    ),

    where("active", "==", true),
  ];

  if (categorySlug) {
    constraints.push(
      where("categorySlug", "==", categorySlug)
    );
  }

  if (inStockOnly) {
    constraints.push(
      where("inStock", "==", true)
    );
  }

  constraints.push(getSearchOrder(sortBy));

  if (cursor) {
    constraints.push(startAfter(cursor));
  }

  // Fetch additional candidates because some will be
  // removed by multi-keyword and price validation.
  const scanLimit = Math.min(
    pageSize * 5,
    250
  );

  constraints.push(limit(scanLimit));

  const searchQuery = query(
    collection(db, SEARCH_INDEX_COLLECTION),
    ...constraints
  );

  const snapshot = await getDocs(searchQuery);

  const results: SearchResult[] = [];

  let lastProcessedDocument:
    | QueryDocumentSnapshot<DocumentData>
    | null = null;

  for (const document of snapshot.docs) {
    lastProcessedDocument = document;

    const data = document.data();

    if (!isValidIndexEntry(data)) {
      continue;
    }

    if (
      !matchesAllQueryWords(
        data.nameTokens,
        queryWords
      )
    ) {
      continue;
    }

    const price = normalizeNumber(data.price);

    if (
      minPrice !== undefined &&
      price < minPrice
    ) {
      continue;
    }

    if (
      maxPrice !== undefined &&
      price > maxPrice
    ) {
      continue;
    }

    results.push(
      toSearchResult(
        data,
        queryLower,
        queryWords
      )
    );

    // Stop at the last returned document.
    // Unprocessed documents will be fetched on the next page.
    if (results.length >= pageSize) {
      break;
    }
  }

  const scannedAllDocuments =
    lastProcessedDocument !== null &&
    lastProcessedDocument.id ===
      snapshot.docs[snapshot.docs.length - 1]?.id;

  const queryMayHaveMore =
    snapshot.docs.length === scanLimit;

  const nextCursor =
    lastProcessedDocument &&
    (
      results.length >= pageSize ||
      (scannedAllDocuments && queryMayHaveMore)
    )
      ? lastProcessedDocument
      : null;

  return {
    results,
    cursor: nextCursor,
  };
}

// ============================================================
// 3. AUTOCOMPLETE SUGGESTIONS
// ============================================================

/**
 * Generate product and category suggestions.
 *
 * Uses a limited number of Firestore reads.
 */
export async function getSuggestions(
  rawQuery: string
): Promise<Suggestion[]> {
  const queryLower = normalizeSearchQuery(rawQuery);

  if (queryLower.length < MIN_QUERY_LENGTH) {
    return [];
  }

  const queryWords = getQueryWords(queryLower);

  if (queryWords.length === 0) {
    return [];
  }

  const anchorWord = getLongestWord(queryWords);

  const anchorVariants = buildWordVariants(anchorWord);

  if (!anchorVariants.length) {
    return [];
  }

  const productQuery = query(
    collection(db, SEARCH_INDEX_COLLECTION),

    where(
      "nameTokens",
      "array-contains-any",
      anchorVariants
    ),

    where("active", "==", true),

    orderBy("searchScore", "desc"),

    limit(MAX_SUGGESTION_RESULTS)
  );

  const categoryQuery = query(
    collection(db, CATEGORIES_COLLECTION),
    limit(MAX_CATEGORY_RESULTS)
  );

  const [productSnapshot, categorySnapshot] =
    await Promise.all([
      getDocs(productQuery).catch((error) => {
        reportSearchError("getSuggestions.products", error);
        return null;
      }),

      getDocs(categoryQuery).catch((error) => {
        reportSearchError("getSuggestions.categories", error);
        return null;
      }),
    ]);

  const productSuggestions: ScoredProduct[] = [];

  for (const document of productSnapshot?.docs ?? []) {
    const data = document.data();

    if (!isValidIndexEntry(data)) continue;

    if (
      !matchesAllQueryWords(
        data.nameTokens,
        queryWords
      )
    ) {
      continue;
    }

    const result = toSearchResult(
      data,
      queryLower,
      queryWords
    );

    productSuggestions.push({
      result,
      score: result.relevanceScore,
    });
  }

  // Suggestion ranking is independent of paginated results,
  // so local sorting is safe here.
  productSuggestions.sort(
    (a, b) => b.score - a.score
  );

  const products: Suggestion[] = productSuggestions
    .slice(0, 5)
    .map(({ result }) => ({
      text: result.name,
      type: "product",
      slug: result.slug,
      image: result.primaryImage,
    }));

  const categories: CategorySuggestion[] = (
    categorySnapshot?.docs ?? []
  )
    .filter((document) => {
      const name = normalizeSearchQuery(
        String(document.data().name ?? "")
      );

      return (
        name.length > 0 &&
        queryWords.every((word) =>
          name.includes(word)
        )
      );
    })
    .slice(0, 3)
    .map((document) => {
      const data = document.data();

      return {
        text: String(data.name ?? ""),
        type: "category" as const,
        slug: String(data.slug ?? ""),
      };
    });

  return [...products, ...categories].slice(0, 7);
}

// ============================================================
// 4. POPULAR SEARCHES
// ============================================================

/**
 * Return trending searches.
 *
 * If there isn't enough analytics data, fall back
 * to category names.
 */
export async function getPopularSearches(): Promise<string[]> {
  try {
    const trending = await getTrendingSearches(8);

    const popularQueries = trending
      .map((item) => item.query)
      .filter(
        (value) =>
          typeof value === "string" &&
          value.trim().length > 0
      );

    if (popularQueries.length >= 3) {
      return popularQueries.slice(0, 8);
    }
  } catch (error) {
    reportSearchError("getPopularSearches.trending", error);
  }

  try {
    const categoryQuery = query(
      collection(db, CATEGORIES_COLLECTION),
      limit(30)
    );

    const snapshot = await getDocs(categoryQuery);

    return snapshot.docs
      .map((document) =>
        String(document.data().name ?? "").trim()
      )
      .filter(Boolean)
      .slice(0, 8);
  } catch (error) {
    reportSearchError("getPopularSearches.categories", error);
    return [];
  }
}

// ============================================================
// 5. RECENT SEARCHES
// ============================================================

/**
 * Safely retrieve recent searches from localStorage.
 *
 * Browser-only access is guarded for SSR compatibility.
 */
export function getRecentSearches(): string[] {
  if (typeof window === "undefined") {
    return [];
  }

  try {
    const raw = window.localStorage.getItem(
      RECENT_SEARCHES_KEY
    );

    if (!raw) return [];

    const parsed: unknown = JSON.parse(raw);

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .filter(
        (item): item is string =>
          typeof item === "string" &&
          item.trim().length > 0
      )
      .slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

/**
 * Save a recent search.
 *
 * New searches appear first.
 * Duplicate searches are removed case-insensitively.
 */
export function saveRecentSearch(
  rawQuery: string
): void {
  if (typeof window === "undefined") {
    return;
  }

  const value = rawQuery
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_QUERY_LENGTH);

  if (normalizeSearchQuery(value).length < MIN_QUERY_LENGTH) {
    return;
  }

  try {
    const existing = getRecentSearches();

    const updated = [
      value,

      ...existing.filter(
        (item) =>
          normalizeSearchQuery(item) !==
          normalizeSearchQuery(value)
      ),
    ].slice(0, MAX_RECENT_SEARCHES);

    window.localStorage.setItem(
      RECENT_SEARCHES_KEY,
      JSON.stringify(updated)
    );
  } catch {
    // Recent searches must never interrupt shopping.
  }
}

/**
 * Clear stored recent searches.
 */
export function clearRecentSearchesStorage(): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    window.localStorage.removeItem(
      RECENT_SEARCHES_KEY
    );
  } catch {
    // Ignore restricted storage environments.
  }
}

// ============================================================
// 6. LEVENSHTEIN DISTANCE
// ============================================================

/**
 * Calculate the edit distance between two strings.
 *
 * Uses O(min(m,n)) memory instead of a full matrix.
 */
export function levenshteinDistance(
  a: string,
  b: string
): number {
  if (a === b) return 0;

  if (!a.length) return b.length;
  if (!b.length) return a.length;

  // Keep the shorter string in the working array.
  if (a.length < b.length) {
    [a, b] = [b, a];
  }

  let previous = Array.from(
    { length: b.length + 1 },
    (_, index) => index
  );

  let current = new Array<number>(
    b.length + 1
  );

  for (let i = 1; i <= a.length; i++) {
    current[0] = i;

    for (let j = 1; j <= b.length; j++) {
      const cost =
        a[i - 1] === b[j - 1] ? 0 : 1;

      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + cost
      );
    }

    [previous, current] = [
      current,
      previous,
    ];
  }

  return previous[b.length];
}

// ============================================================
// 7. SMART NO-RESULT SUGGESTIONS
// ============================================================

/**
 * Get related products, related categories,
 * trending searches and possible query corrections.
 *
 * Used when a customer's search returns no results.
 */
export async function getSmartSuggestions(
  failedQuery: string
): Promise<SmartSuggestion> {
  const queryLower = normalizeSearchQuery(failedQuery);

  const words = getQueryWords(queryLower);

  if (!queryLower) {
    return {
      relatedProducts: [],
      relatedCategories: [],
      trendingNow: [],
    };
  }

  const anchorWord = getLongestWord(words);

  const anchorVariants = buildWordVariants(
    anchorWord
  );

  const productQuery = anchorVariants.length
    ? query(
        collection(db, SEARCH_INDEX_COLLECTION),

        where(
          "nameTokens",
          "array-contains-any",
          anchorVariants
        ),

        where("active", "==", true),

        orderBy("searchScore", "desc"),

        limit(MAX_SMART_RESULTS)
      )
    : null;

  const categoryQuery = query(
    collection(db, CATEGORIES_COLLECTION),
    limit(MAX_CATEGORY_RESULTS)
  );

  const [trendingResult, productsResult, categoriesResult] =
    await Promise.allSettled([
      getTrendingSearches(8),

      productQuery
        ? getDocs(productQuery)
        : Promise.resolve(null),

      getDocs(categoryQuery),
    ]);

  // ----------------------------------------------------------
  // Trending searches
  // ----------------------------------------------------------

  const trendingNow =
    trendingResult.status === "fulfilled"
      ? trendingResult.value
          .map((item) => item.query)
          .filter(Boolean)
      : [];

  // ----------------------------------------------------------
  // Related products
  // ----------------------------------------------------------

  const relatedProducts: SearchResult[] = [];

  if (
    productsResult.status === "fulfilled" &&
    productsResult.value
  ) {
    const scoredProducts: ScoredProduct[] = [];

    for (const document of productsResult.value.docs) {
      const data = document.data();

      if (!isValidIndexEntry(data)) continue;

      const result = toSearchResult(
        data,
        queryLower,
        words
      );

      scoredProducts.push({
        result,
        score: result.relevanceScore,
      });
    }

    scoredProducts.sort(
      (a, b) => b.score - a.score
    );

    relatedProducts.push(
      ...scoredProducts
        .slice(0, 5)
        .map((item) => item.result)
    );
  }

  // ----------------------------------------------------------
  // Related categories
  // ----------------------------------------------------------

  const relatedCategories: SmartSuggestion["relatedCategories"] = [];

  if (categoriesResult.status === "fulfilled") {
    for (const document of categoriesResult.value.docs) {
      const data = document.data();

      const name = normalizeSearchQuery(
        String(data.name ?? "")
      );

      const isRelated =
        words.length > 0 &&
        words.some((word) => name.includes(word));

      if (!isRelated) continue;

      relatedCategories.push({
        id: document.id,
        name: String(data.name ?? ""),
        slug: String(data.slug ?? ""),
      });

      if (relatedCategories.length >= 5) break;
    }
  }

  // ----------------------------------------------------------
  // Typo correction
  // ----------------------------------------------------------

  let correctedQuery: string | undefined;

  let bestDistance = Infinity;

  for (const trendingQuery of trendingNow) {
    const candidate = normalizeSearchQuery(
      trendingQuery
    );

    if (
      !candidate ||
      candidate === queryLower
    ) {
      continue;
    }

    // Avoid comparing completely unrelated phrases.
    if (
      Math.abs(candidate.length - queryLower.length) > 2
    ) {
      continue;
    }

    const distance = levenshteinDistance(
      queryLower,
      candidate
    );

    const allowedDistance =
      queryLower.length <= 5 ? 1 : 2;

    if (
      distance > 0 &&
      distance <= allowedDistance &&
      distance < bestDistance
    ) {
      bestDistance = distance;
      correctedQuery = trendingQuery;
    }
  }

  return {
    correctedQuery,
    relatedProducts,
    relatedCategories,
    trendingNow,
  };
}

// ============================================================
// ERROR HANDLING
// ============================================================

function reportSearchError(
  operation: string,
  error: unknown
): void {
  if (import.meta.env.DEV) {
    console.error(
      `[PakCart Search] ${operation} failed:`,
      error
    );
  }
}
