
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  query,
  limit,
  startAfter,
  writeBatch,
  type DocumentData,
  type QueryDocumentSnapshot,
} from "firebase/firestore";

import { db } from "@/lib/firebase";

import { categoryFirestoreService } from "@/services/categoryFirestoreService";

import type {
  Product,
  Category,
  ParentCategory,
  SearchIndexEntry,
} from "@shared/schema";

// ============================================================
// CONFIGURATION
// ============================================================

const SEARCH_INDEX_COLLECTION = "searchIndex";
const PRODUCTS_COLLECTION = "products";

const BATCH_SIZE = 450;
const FETCH_PAGE_SIZE = 450;

const MIN_PREFIX_LENGTH = 2;
const MAX_PREFIX_LENGTH = 24;

const MAX_TOKENS_PER_PRODUCT = 300;

// ============================================================
// TYPES
// ============================================================

interface CategoryMaps {
  categories: Map<string, Category>;
  parentCategories: Map<string, ParentCategory>;
}

interface SearchableProductData {
  name: string;
  slug: string;
  description: string;
  longDescription?: string;
  labels: string[];
  features: string[];
  specifications: Record<string, unknown>;
  variants: Product["variants"];
  categoryName: string;
  parentCategoryName: string;
}

// ============================================================
// TEXT NORMALIZATION
// ============================================================

/**
 * Normalize text for consistent search indexing.
 *
 * Supports Unicode text, including Urdu and English.
 *
 * Examples:
 * "  SMART-WATCH  " -> "smart watch"
 * "Café" -> "cafe"
 */
export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// ============================================================
// TOKEN GENERATION
// ============================================================

/**
 * Generate full-word and prefix tokens.
 *
 * Example:
 * "smart watch"
 *
 * Produces tokens including:
 * smart, sma, smar, watch, wa, wat, watc
 *
 * This preserves compatibility with the existing
 * searchService.ts array-contains-any queries.
 */
export function generateTokens(
  ...values: Array<string | string[] | undefined | null>
): string[] {
  const tokens = new Set<string>();

  for (const value of values) {
    const text = Array.isArray(value)
      ? value.join(" ")
      : value ?? "";

    const normalized = normalizeSearchText(text);

    if (!normalized) continue;

    const words = normalized.split(" ");

    for (const word of words) {
      if (word.length < MIN_PREFIX_LENGTH) continue;

      // Always include the complete word.
      tokens.add(word);

      // Generate prefixes for autocomplete and partial searches.
      const maxPrefixLength = Math.min(
        word.length,
        MAX_PREFIX_LENGTH
      );

      for (
        let i = MIN_PREFIX_LENGTH;
        i < maxPrefixLength;
        i++
      ) {
        tokens.add(word.slice(0, i));

        if (tokens.size >= MAX_TOKENS_PER_PRODUCT) {
          return Array.from(tokens);
        }
      }

      if (tokens.size >= MAX_TOKENS_PER_PRODUCT) {
        return Array.from(tokens);
      }
    }
  }

  return Array.from(tokens);
}

// ============================================================
// SPECIFICATION EXTRACTION
// ============================================================

/**
 * Convert nested specification values into searchable text.
 */
function extractSpecificationText(
  value: unknown,
  depth = 0
): string[] {
  if (depth > 4 || value == null) {
    return [];
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return [String(value)];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) =>
      extractSpecificationText(item, depth + 1)
    );
  }

  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>)
      .flatMap((item) =>
        extractSpecificationText(item, depth + 1)
      );
  }

  return [];
}

// ============================================================
// SEARCHABLE CONTENT
// ============================================================

/**
 * Build all searchable product fields.
 */
function buildSearchableProductData(
  product: Product,
  category?: Category,
  parentCategory?: ParentCategory
): SearchableProductData {
  const labels = Array.isArray(product.labels)
    ? product.labels.filter(
        (value): value is string =>
          typeof value === "string"
      )
    : [];

  const features = Array.isArray(product.features)
    ? product.features.filter(
        (value): value is string =>
          typeof value === "string"
      )
    : [];

  const specifications =
    product.specifications &&
    typeof product.specifications === "object"
      ? product.specifications
      : {};

  const variants = Array.isArray(product.variants)
    ? product.variants
    : [];

  return {
    name: product.name ?? "",
    slug: product.slug ?? "",
    description: product.description ?? "",
    longDescription: product.longDescription ?? "",
    labels,
    features,
    specifications,
    variants,
    categoryName: category?.name ?? "",
    parentCategoryName: parentCategory?.name ?? "",
  };
}

/**
 * Build all tokens from product information.
 */
function buildProductTokens(
  data: SearchableProductData
): string[] {
  const specificationValues = extractSpecificationText(
    data.specifications
  );

  const variantValues = data.variants.flatMap((variant) => [
    variant.name,
    ...variant.options.map((option) => option.value),
  ]);

  return generateTokens(
    data.name,
    data.slug,
    data.categoryName,
    data.parentCategoryName,
    data.labels,
    data.features,
    variantValues,
    data.description,
    data.longDescription,
    specificationValues
  );
}

// ============================================================
// SEARCH RELEVANCE SCORE
// ============================================================

/**
 * Calculate a bounded popularity score.
 *
 * Search relevance is handled separately by searchService.ts.
 * This score is primarily used for ranking popular products.
 */
function computeSearchScore(product: Product): number {
  const rating = Number(product.rating ?? 0);

  const reviewCount = Number(product.reviewCount ?? 0);

  const safeRating = Number.isFinite(rating)
    ? Math.min(Math.max(rating, 0), 5)
    : 0;

  const safeReviewCount = Number.isFinite(reviewCount)
    ? Math.max(reviewCount, 0)
    : 0;

  const labels = Array.isArray(product.labels)
    ? product.labels
    : [];

  const isBestSeller = labels.includes("Best Seller");

  const inStock = product.inStock === true;

  // Rating: maximum 50 points.
  const ratingScore = safeRating * 10;

  // Review popularity: maximum 20 points.
  const reviewScore = Math.min(
    Math.log1p(safeReviewCount) * 4,
    20
  );

  const bestSellerScore = isBestSeller ? 20 : 0;

  const stockScore = inStock ? 10 : 0;

  return Number(
    (
      ratingScore +
      reviewScore +
      bestSellerScore +
      stockScore
    ).toFixed(2)
  );
}

// ============================================================
// INDEX ENTRY BUILDER
// ============================================================

/**
 * Build a Firestore search index document.
 *
 * IMPORTANT:
 * The returned structure intentionally preserves the
 * existing SearchIndexEntry schema.
 */
function buildIndexEntry(
  product: Product,
  category?: Category,
  parentCategory?: ParentCategory
): SearchIndexEntry {
  const searchableData = buildSearchableProductData(
    product,
    category,
    parentCategory
  );

  const rating = Number(product.rating ?? 0);

  const reviewCount = Number(product.reviewCount ?? 0);

  const price = Number(product.price);

  const images = Array.isArray(product.images)
    ? product.images
    : [];

  const labels = searchableData.labels;

  return {
    productId: product.id,

    name: searchableData.name,

    nameLower: normalizeSearchText(searchableData.name),

    nameTokens: buildProductTokens(searchableData),

    categoryName: searchableData.categoryName,

    categorySlug: category?.slug ?? "",

    parentCategoryName: searchableData.parentCategoryName,

    price: Number.isFinite(price) && price > 0 ? price : 0,

    primaryImage:
      typeof images[0] === "string"
        ? images[0]
        : "",

    slug: searchableData.slug,

    labels,

    inStock: product.inStock === true,

    active: product.active !== false,

    rating: Number.isFinite(rating)
      ? Math.min(Math.max(rating, 0), 5)
      : 0,

    reviewCount: Number.isFinite(reviewCount)
      ? Math.max(reviewCount, 0)
      : 0,

    searchScore: computeSearchScore(product),
  };
}

// ============================================================
// CATEGORY LOOKUP
// ============================================================

/**
 * Fetch categories once and reuse them during index building.
 */
async function getCategoryMaps(): Promise<CategoryMaps> {
  const [
    categories,
    parentCategories,
  ] = await Promise.all([
    categoryFirestoreService.getAllCategories(),
    categoryFirestoreService.getAllParentCategories(),
  ]);

  return {
    categories: new Map(
      categories.map((category) => [
        category.id,
        category,
      ])
    ),

    parentCategories: new Map(
      parentCategories.map((category) => [
        category.id,
        category,
      ])
    ),
  };
}

/**
 * Resolve product category relationships.
 */
function resolveCategories(
  product: Product,
  maps: CategoryMaps
): {
  category?: Category;
  parentCategory?: ParentCategory;
} {
  const category = maps.categories.get(product.categoryId);

  const parentCategory = category?.parentCategoryId
    ? maps.parentCategories.get(category.parentCategoryId)
    : undefined;

  return {
    category,
    parentCategory,
  };
}

// ============================================================
// FIRESTORE BATCH HELPERS
// ============================================================

/**
 * Commit operations in safe Firestore batch sizes.
 */
async function commitInChunks(
  operations: Array<{
    id: string;
    data?: SearchIndexEntry;
  }>
): Promise<void> {
  for (
    let i = 0;
    i < operations.length;
    i += BATCH_SIZE
  ) {
    const batch = writeBatch(db);

    const chunk = operations.slice(
      i,
      i + BATCH_SIZE
    );

    for (const operation of chunk) {
      const ref = doc(
        db,
        SEARCH_INDEX_COLLECTION,
        operation.id
      );

      if (operation.data) {
        batch.set(ref, operation.data);
      } else {
        batch.delete(ref);
      }
    }

    await batch.commit();
  }
}

// ============================================================
// PAGINATED PRODUCT FETCHING
// ============================================================

/**
 * Fetch products page by page.
 *
 * Avoids downloading the complete product collection
 * in a single Firestore request.
 */
async function forEachProductPage(
  callback: (
    products: Product[]
  ) => Promise<void>
): Promise<Set<string>> {
  const productIds = new Set<string>();

  let cursor:
    | QueryDocumentSnapshot<DocumentData>
    | null = null;

  while (true) {
    const constraints = [
      ...(cursor ? [startAfter(cursor)] : []),
      limit(FETCH_PAGE_SIZE),
    ];

    const productsQuery = query(
      collection(db, PRODUCTS_COLLECTION),
      ...constraints
    );

    const snapshot = await getDocs(productsQuery);

    if (snapshot.empty) break;

    const products = snapshot.docs.map((document) => ({
      ...document.data(),
      id: document.id,
    })) as Product[];

    for (const product of products) {
      productIds.add(product.id);
    }

    await callback(products);

    cursor = snapshot.docs[snapshot.docs.length - 1];

    if (snapshot.docs.length < FETCH_PAGE_SIZE) {
      break;
    }
  }

  return productIds;
}

// ============================================================
// STALE INDEX CLEANUP
// ============================================================

/**
 * Delete search index documents for products that no longer exist.
 *
 * This prevents deleted products from appearing in search.
 *
 * Run only during an intentional full index rebuild.
 */
async function removeStaleIndexEntries(
  validProductIds: Set<string>
): Promise<number> {
  let cursor:
    | QueryDocumentSnapshot<DocumentData>
    | null = null;

  let deletedCount = 0;

  while (true) {
    const constraints = [
      ...(cursor ? [startAfter(cursor)] : []),
      limit(FETCH_PAGE_SIZE),
    ];

    const indexQuery = query(
      collection(db, SEARCH_INDEX_COLLECTION),
      ...constraints
    );

    const snapshot = await getDocs(indexQuery);

    if (snapshot.empty) break;

    const staleOperations = snapshot.docs
      .filter(
        (document) => !validProductIds.has(document.id)
      )
      .map((document) => ({
        id: document.id,
      }));

    if (staleOperations.length > 0) {
      await commitInChunks(staleOperations);
      deletedCount += staleOperations.length;
    }

    cursor = snapshot.docs[snapshot.docs.length - 1];

    if (snapshot.docs.length < FETCH_PAGE_SIZE) {
      break;
    }
  }

  return deletedCount;
}

// ============================================================
// MAIN SEARCH INDEX SERVICE
// ============================================================

export const searchIndexService = {

  /**
   * Rebuild the complete product search index.
   *
   * Features:
   * - Paginated product fetching.
   * - Reusable category lookups.
   * - Expanded searchable content.
   * - Safe Firestore batches.
   * - Stale index cleanup.
   *
   * Recommended for initial setup and manual admin rebuilds.
   */
  async buildSearchIndex(): Promise<void> {
    const maps = await getCategoryMaps();

    const validProductIds = await forEachProductPage(
      async (products) => {
        const operations = products.map((product) => {
          const {
            category,
            parentCategory,
          } = resolveCategories(product, maps);

          const entry = buildIndexEntry(
            product,
            category,
            parentCategory
          );

          return {
            id: product.id,
            data: entry,
          };
        });

        await commitInChunks(operations);
      }
    );

    await removeStaleIndexEntries(validProductIds);
  },

  /**
   * Update the search index for one product.
   *
   * Automatically removes the index entry if the product
   * no longer exists.
   */
  async updateSearchIndexForProduct(
    productId: string
  ): Promise<void> {
    if (
      typeof productId !== "string" ||
      !productId.trim()
    ) {
      throw new Error("A valid product ID is required.");
    }

    const productRef = doc(
      db,
      PRODUCTS_COLLECTION,
      productId
    );

    const productSnapshot = await getDoc(productRef);

    if (!productSnapshot.exists()) {
      await this.deleteSearchIndexForProduct(productId);
      return;
    }

    const product = {
      ...productSnapshot.data(),
      id: productSnapshot.id,
    } as Product;

    const maps = await getCategoryMaps();

    const {
      category,
      parentCategory,
    } = resolveCategories(product, maps);

    const entry = buildIndexEntry(
      product,
      category,
      parentCategory
    );

    await setDoc(
      doc(db, SEARCH_INDEX_COLLECTION, productId),
      entry
    );
  },

  /**
   * Delete a product's search index entry.
   */
  async deleteSearchIndexForProduct(
    productId: string
  ): Promise<void> {
    if (
      typeof productId !== "string" ||
      !productId.trim()
    ) {
      throw new Error("A valid product ID is required.");
    }

    await deleteDoc(
      doc(db, SEARCH_INDEX_COLLECTION, productId)
    );
  },

  /**
   * Rebuild the index for all products.
   *
   * Alias for compatibility with future admin UI actions.
   */
  async rebuild(): Promise<void> {
    await this.buildSearchIndex();
  },
};
