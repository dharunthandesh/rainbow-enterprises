'use client';

import React, { useState, useRef, useEffect, useSyncExternalStore } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Sparkles,
  X,
  Maximize2,
  Minimize2,
  Send,
  Plus,
  Check,
  ChevronRight,
  ArrowRight,
  ShoppingCart
} from 'lucide-react';
import {
  useCart,
  getCartRejectionMessage,
  isProductAvailable,
  getAvailableStock,
  CartItem,
} from '@/store/useCart';
import { encodePublicAssetPath, getProducts, getProductsByIds } from '@/lib/products';
import { Product, isSupabaseConfigured } from '@/lib/supabase';
import { useToast } from '@/hooks/use-toast';

export interface ProductVariantOption {
  size: string;
  price: number;
  product: Product;
}

interface ChatMessage {
  id: string;
  sender: 'user' | 'bot';
  text?: string;
  categoryTitle?: string;
  products?: Product[];
  actionButton?: {
    label: string;
    action: 'add-ghee-to-cart' | 'open-size-selector';
    product?: Product;
  };
  activeSelectorProduct?: {
    product: Product;
    variants: ProductVariantOption[];
    selectedSize: string;
    isConfirmed?: boolean;
  };
  crossSellProducts?: Product[];
  suggestionPills?: string[];
  timestamp: Date;
}

const quickCategories = [
  {
    name: 'Desi Cow Ghee',
    query: 'Tell me more about Desi Cow Ghee',
    image: '/products/RAINBOW ENTERPRISES/2. Ghees/COW GHEE_1.png',
  },
  {
    name: 'Cold Pressed Oils',
    query: 'Show me Cold Pressed Oils',
    image: '/products/RAINBOW ENTERPRISES/1. Cold Pressed Oils/GINGELLY_OIL_1.png',
  },
  {
    name: 'Pure Honey in India',
    query: 'Tell me about Pure Raw Honey',
    image: '/products/RAINBOW ENTERPRISES/3. Honeys/CAVE_HONEY_2.png',
  },
  {
    name: 'Ancient Millets',
    query: 'Recommend ancient millets and rice',
    image: '/products/RAINBOW ENTERPRISES/12. Rice/BLACK-KAVUNI-RICE.jpg',
  },
];

// Helper: parse weight for sorting (e.g. "100ml" -> 100, "1L" -> 1000, "1Kg" -> 1000)
export const parseWeightValue = (w: string): number => {
  const norm = w.toLowerCase().trim();
  if (norm === 's') return 0.5;
  if (norm === 'm') return 1;
  if (norm === 'l') return 2;
  if (norm === 'xl') return 3;
  if (norm === 'xxl') return 4;
  if (norm.endsWith('kg')) return (parseFloat(norm) || 1) * 1000;
  if (norm.endsWith('ml')) return parseFloat(norm) || 1;
  if (
    norm.endsWith('litre') ||
    norm.endsWith('litres') ||
    norm.endsWith('ltr') ||
    norm.endsWith('l')
  ) {
    return (parseFloat(norm) || 1) * 1000;
  }
  if (norm.endsWith('gm') || norm.endsWith('gms') || norm.endsWith('g')) {
    return parseFloat(norm) || 1;
  }
  if (norm.includes('nos') || norm.includes('no')) return parseFloat(norm) || 1;
  return 0;
};

// Helper: check if any available variant of a product is already in the cart
export const isAnyProductVariantInCart = (
  product: Pick<Product, 'id' | 'name'>,
  cartItems: CartItem[]
): boolean => {
  const normalizedName = product.name.trim().toLowerCase();
  return cartItems.some(
    (item) =>
      isProductAvailable(item.product) &&
      (item.product.id === product.id ||
        item.product.name.trim().toLowerCase() === normalizedName)
  );
};

// Helper: resolve Coconut Oil recommendation strictly from matching products (no unrelated fallback)
export const resolveCoconutOilRecommendation = (pool: Product[]): Product | null => {
  return (
    pool.find((p) => p.name.trim().toLowerCase() === 'coconut oil' && p.weight === '100ml') ||
    pool.find((p) => p.name.trim().toLowerCase() === 'coconut oil') ||
    pool.find((p) => p.name.trim().toLowerCase().includes('coconut oil')) ||
    null
  );
};

// Helper: resolve Ghee recommendations strictly from matching products (no unrelated fallback)
export const resolveGheeRecommendations = (pool: Product[]): Product[] => {
  const cowGhee =
    pool.find((p) => p.name.trim().toLowerCase() === 'cow ghee' && p.weight === '240g') ||
    pool.find((p) => p.name.trim().toLowerCase() === 'cow ghee') ||
    pool.find((p) => p.name.trim().toLowerCase().includes('ghee')) ||
    null;

  const desiCowGhee =
    pool.find((p) => p.name.trim().toLowerCase() === 'desi cow ghee' && p.weight === '240g') ||
    pool.find((p) => p.name.trim().toLowerCase() === 'desi cow ghee') ||
    null;

  const gheeProducts: Product[] = [];
  if (cowGhee) gheeProducts.push(cowGhee);
  if (desiCowGhee && desiCowGhee.id !== cowGhee?.id) gheeProducts.push(desiCowGhee);
  return gheeProducts;
};

// Helper: format confirmation text strictly from actually available cross-sell products
export const buildAddToCartSuccessMessage = (
  addedProduct: Product,
  variantLabel: string,
  crossSells: Product[]
): string => {
  const baseText = `You've successfully added ${addedProduct.name} (${variantLabel}) to your cart — a wonderful choice for everyday cooking and wellness.`;
  const names = crossSells.map((p) => p.name).filter(Boolean);
  if (names.length === 0) {
    return baseText;
  }
  const formattedNames =
    names.length === 1
      ? names[0]
      : names.length === 2
        ? `${names[0]} and ${names[1]}`
        : `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
  return `${baseText} You might also like ${formattedNames}, currently available in our store.`;
};

export interface FreshProductValidationResult {
  ok: boolean;
  product: Product | null;
  reason?: 'unavailable' | 'validation_error';
  title?: string;
  description?: string;
}

// Revalidate a chatbot-recommended SKU against live Supabase inventory before adding to cart
export async function validateChatbotProductStock(
  product: Product,
  fetchProductsByIds: (ids: string[]) => Promise<Product[]> = getProductsByIds,
  supabaseReady: boolean = isSupabaseConfigured
): Promise<FreshProductValidationResult> {
  if (!supabaseReady) {
    return {
      ok: false,
      product: null,
      reason: 'validation_error',
      title: 'Unable to Verify Stock',
      description: 'Live store inventory could not be verified right now. Please try again.',
    };
  }

  try {
    const liveProducts = await fetchProductsByIds([product.id]);
    const liveProduct = liveProducts.find((p) => p.id === product.id) || null;

    if (!liveProduct || !isProductAvailable(liveProduct) || getAvailableStock(liveProduct) <= 0) {
      const unavailableProduct: Product = liveProduct ?? {
        ...product,
        is_active: false,
        stock: 0,
      };
      const rejection = getCartRejectionMessage(unavailableProduct);
      return {
        ok: false,
        product: liveProduct,
        reason: 'unavailable',
        title: rejection.title,
        description: rejection.description,
      };
    }

    return {
      ok: true,
      product: liveProduct,
    };
  } catch (err) {
    console.warn('[AIChatbot] Fresh stock validation failed:', err);
    return {
      ok: false,
      product: null,
      reason: 'validation_error',
      title: 'Unable to Verify Stock',
      description: `Could not verify live stock for ${product.name} (${product.weight}). Please try again.`,
    };
  }
}

// Dynamically retrieve ALL real variants for any product from live product catalogue
export const getVariantsForProduct = (
  product: Product,
  pool: Product[] = []
): ProductVariantOption[] => {
  const normBase = product.name.trim().toLowerCase();
  
  // Find all items sharing the exact product name from the live in-stock pool
  const matching = pool.filter(
    (p) => p.name.trim().toLowerCase() === normBase
  );

  if (matching.length > 0) {
    // Sort by physical size/weight ascending
    const sorted = [...matching].sort(
      (a, b) => parseWeightValue(a.weight || '') - parseWeightValue(b.weight || '')
    );
    return sorted.map((p) => ({
      size: p.weight || 'Standard Pack',
      price: p.price,
      product: p,
    }));
  }

  // Standalone fallback
  return [
    {
      size: product.weight || 'Standard Pack',
      price: product.price,
      product: product,
    },
  ];
};

// Helper: deduplicate products by name so search results show distinct items
const getUniqueProducts = (products: Product[]): Product[] => {
  const seen = new Set<string>();
  const unique: Product[] = [];
  for (const p of products) {
    const key = p.name.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }
  return unique;
};

const emptySubscribe = () => () => {};

let chatMsgSeq = 0;
function createChatMessage(
  prefix: string,
  fields: Omit<ChatMessage, 'id' | 'timestamp'>
): ChatMessage {
  chatMsgSeq += 1;
  return {
    id: `${prefix}-${chatMsgSeq}-${Date.now()}`,
    timestamp: new Date(),
    ...fields,
  };
}

export function AIChatbot() {
  const router = useRouter();
  const { toast } = useToast();
  const isHydrated = useSyncExternalStore(emptySubscribe, () => true, () => false);
  const cartItems = useCart((state) => state.items);
  const addItem = useCart((state) => state.addItem);
  const rawCartCount = useCart((state) => state.getCartCount());
  const cartCount = isHydrated ? rawCartCount : 0;

  const [isOpen, setIsOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [inputText, setInputText] = useState('');
  const [activeSuggestions, setActiveSuggestions] = useState<string[]>([]);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Live Supabase products state (strictly is_active === true and stock > 0)
  const [availableProducts, setAvailableProducts] = useState<Product[]>([]);
  const [isLoadingProducts, setIsLoadingProducts] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isValidatingAdd, setIsValidatingAdd] = useState<boolean>(false);

  // Fetch live active & in-stock products from Supabase on mount
  useEffect(() => {
    let isMounted = true;
    async function loadLiveProducts() {
      setIsLoadingProducts(true);
      setLoadError(null);
      try {
        const liveData = await getProducts();
        if (isMounted) {
          // Strictly enforce is_active === true and stock > 0
          const validProducts = (liveData || []).filter(
            (p) => Boolean(p.is_active) && Number(p.stock ?? 0) > 0
          );
          setAvailableProducts(validProducts);
        }
      } catch (err: unknown) {
        console.error('[AIChatbot] Error loading live Supabase products:', err);
        if (isMounted) {
          setLoadError(err instanceof Error ? err.message : 'Unable to connect to live catalogue.');
        }
      } finally {
        if (isMounted) {
          setIsLoadingProducts(false);
        }
      }
    }

    loadLiveProducts();
    return () => {
      isMounted = false;
    };
  }, []);

  // Initial chat state matching reference
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      sender: 'bot',
      text: 'Welcome to ROOTS VEYR ONLINE 👋\n\nAsk me anything you are interested in.',
      timestamp: new Date(),
    },
  ]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    if (isOpen) {
      scrollToBottom();
    }
  }, [messages, isOpen]);

  const isProductInCart = (product: Pick<Product, 'id' | 'name'>) => {
    return isAnyProductVariantInCart(product, cartItems);
  };

  const syncValidatedProductInPool = (
    targetId: string,
    liveProduct: Product | null,
    isUnavailable: boolean
  ) => {
    setAvailableProducts((prev) => {
      if (isUnavailable || !liveProduct || !isProductAvailable(liveProduct)) {
        return prev.filter((p) => p.id !== targetId);
      }
      const exists = prev.some((p) => p.id === liveProduct.id);
      return exists
        ? prev.map((p) => (p.id === liveProduct.id ? liveProduct : p))
        : [...prev, liveProduct];
    });
  };

  // Open Size Selector Card for any product
  const handleOpenSizeSelector = (product: Product) => {
    const variants = getVariantsForProduct(product, availableProducts);

    // 1. Add user bubble: "Add to cart"
    const userBubble = createChatMessage('user-btn', {
      sender: 'user',
      text: 'Add to cart',
    });

    // Find current variant or default to first size
    const initialSize = variants.find((v) => v.product.id === product.id)?.size || variants[0]?.size || product.weight;

    // 2. Add bot message containing the exact Size Selection Card with real sizes & prices
    const botCardMsg = createChatMessage('bot-size', {
      sender: 'bot',
      activeSelectorProduct: {
        product,
        variants,
        selectedSize: initialSize,
      },
    });

    setMessages((prev) => [...prev, userBubble, botCardMsg]);
  };

  // When user toggles a size pill in the card
  const handleSelectSize = (msgId: string, sizeName: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id === msgId && m.activeSelectorProduct) {
          return {
            ...m,
            activeSelectorProduct: {
              ...m.activeSelectorProduct,
              selectedSize: sizeName,
            },
          };
        }
        return m;
      })
    );
  };

  // When user clicks "Confirm" in the Size Selector Card
  const handleConfirmSize = async (msgId: string) => {
    if (isValidatingAdd) return;
    const targetMsg = messages.find((m) => m.id === msgId);
    if (!targetMsg || !targetMsg.activeSelectorProduct) return;

    const { variants, selectedSize } = targetMsg.activeSelectorProduct;
    const selectedVariant = variants.find((v) => v.size === selectedSize) || variants[0];
    const requestedProduct = selectedVariant.product;

    setIsValidatingAdd(true);
    try {
      const validation = await validateChatbotProductStock(requestedProduct);
      if (validation.reason !== 'validation_error') {
        syncValidatedProductInPool(
          requestedProduct.id,
          validation.product,
          validation.reason === 'unavailable'
        );
      }

      if (!validation.ok || !validation.product) {
        const title = validation.title || 'Product Unavailable';
        const description =
          validation.description ||
          `${requestedProduct.name} (${selectedVariant.size}) could not be added right now.`;
        toast({
          variant: 'destructive',
          title,
          description,
        });
        setMessages((prev) => [
          ...prev,
          {
            id: `bot-unavailable-${Date.now()}`,
            sender: 'bot',
            text: description,
            timestamp: new Date(),
          },
        ]);
        return;
      }

      const freshProduct = validation.product;
      const added = addItem(freshProduct, 1);
      if (!added) {
        const rejection = getCartRejectionMessage(freshProduct);
        toast({
          variant: 'destructive',
          title: rejection.title,
          description: rejection.description,
        });
        return;
      }

      const freshSizeLabel = freshProduct.weight || selectedVariant.size;
      toast({
        title: 'Added to cart',
        description: `${freshProduct.name} (${freshSizeLabel}) added to your cart for ₹${freshProduct.price.toFixed(2)}.`,
      });

      // Mark current card as confirmed
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id === msgId && m.activeSelectorProduct) {
            return {
              ...m,
              activeSelectorProduct: {
                ...m.activeSelectorProduct,
                isConfirmed: true,
              },
            };
          }
          return m;
        })
      );

      // Complementary cross-sells from live available products
      const crossSellNames = [
        'Gingelly Oil',
        'Coconut Oil',
        'Virgin Coconut Oil',
        'Groundnut Oil',
        'Mountain Honey',
        'Cave Honey',
        'Black Kavuni',
        'Finger Millet'
      ];
      const potentialCrossSells = crossSellNames
        .filter((name) => name.toLowerCase() !== freshProduct.name.toLowerCase())
        .map((name) =>
          availableProducts.find(
            (p) =>
              p.name.toLowerCase() === name.toLowerCase() &&
              p.id !== freshProduct.id &&
              isProductAvailable(p)
          )
        )
        .filter(Boolean) as Product[];

      const crossSells = getUniqueProducts(potentialCrossSells).slice(0, 4);

      const followUpMsg: ChatMessage = {
        id: `bot-confirm-${Date.now()}`,
        sender: 'bot',
        text: buildAddToCartSuccessMessage(freshProduct, freshSizeLabel, crossSells),
        crossSellProducts: crossSells,
        suggestionPills: ['Checkout', 'View Cart', 'Suggest more products'],
        timestamp: new Date(),
      };

      setMessages((prev) => [...prev, followUpMsg]);
      setActiveSuggestions(['Checkout', 'View Cart', 'Suggest more products']);
    } finally {
      setIsValidatingAdd(false);
    }
  };

  // Direct Add Ghee from action button (matching Image 3)
  const handleDirectAddGhee = async (product: Product) => {
    if (isValidatingAdd) return;

    setIsValidatingAdd(true);
    try {
      const validation = await validateChatbotProductStock(product);
      if (validation.reason !== 'validation_error') {
        syncValidatedProductInPool(
          product.id,
          validation.product,
          validation.reason === 'unavailable'
        );
      }

      if (!validation.ok || !validation.product) {
        const title = validation.title || 'Product Unavailable';
        const description =
          validation.description ||
          `${product.name} (${product.weight || '240g'}) could not be added right now.`;
        toast({
          variant: 'destructive',
          title,
          description,
        });
        setMessages((prev) => [
          ...prev,
          {
            id: `bot-unavailable-${Date.now()}`,
            sender: 'bot',
            text: description,
            timestamp: new Date(),
          },
        ]);
        return;
      }

      const freshProduct = validation.product;
      // 1. Add user message "Add to cart"
      const userBubble: ChatMessage = {
        id: `user-btn-${Date.now()}`,
        sender: 'user',
        text: 'Add to cart',
        timestamp: new Date(),
      };

      // 2. Add product to cart
      const added = addItem(freshProduct, 1);
      if (!added) {
        const rejection = getCartRejectionMessage(freshProduct);
        toast({
          variant: 'destructive',
          title: rejection.title,
          description: rejection.description,
        });
        return;
      }

      const freshWeight = freshProduct.weight || '240g';
      toast({
        title: 'Added to cart',
        description: `${freshProduct.name} (${freshWeight}) added to your cart for ₹${freshProduct.price.toFixed(2)}.`,
      });

      // 3. Prepare cross-sells from live available products
      const crossSellNames = [
        'Gingelly Oil',
        'Coconut Oil',
        'Virgin Coconut Oil',
        'Groundnut Oil',
        'Mountain Honey',
        'Cave Honey'
      ];
      const crossSells = getUniqueProducts(
        crossSellNames
          .filter((name) => name.toLowerCase() !== freshProduct.name.toLowerCase())
          .map((name) =>
            availableProducts.find(
              (p) =>
                p.name.toLowerCase() === name.toLowerCase() &&
                p.id !== freshProduct.id &&
                isProductAvailable(p)
            )
          )
          .filter(Boolean) as Product[]
      ).slice(0, 4);

      const followUpMsg: ChatMessage = {
        id: `bot-confirm-${Date.now()}`,
        sender: 'bot',
        text: buildAddToCartSuccessMessage(freshProduct, freshWeight, crossSells),
        crossSellProducts: crossSells,
        suggestionPills: ['Checkout', 'View Cart', 'Suggest more products'],
        timestamp: new Date(),
      };

      setMessages((prev) => [...prev, userBubble, followUpMsg]);
      setActiveSuggestions(['Checkout', 'View Cart', 'Suggest more products']);
    } finally {
      setIsValidatingAdd(false);
    }
  };

  // Handle clicking suggestion pills like [Checkout]
  const handleSuggestionClick = (pill: string) => {
    if (pill.toLowerCase() === 'checkout') {
      toast({
        title: 'Proceeding to Checkout',
        description: 'Redirecting you to the secure checkout page...',
      });
      setIsOpen(false);
      router.push('/checkout');
      return;
    }

    if (pill.toLowerCase() === 'corporate gifting' || pill.toLowerCase() === 'view corporate gifting') {
      setIsOpen(false);
      router.push('/corporate-gifting');
      return;
    }

    if (pill.toLowerCase() === 'view cart') {
      setIsOpen(false);
      router.push('/cart');
      return;
    }

    handleUserMessage(pill);
  };

  // Handle text input or quick category buttons
  const handleUserMessage = (queryText: string) => {
    if (!queryText.trim()) return;

    const userMsg = createChatMessage('user', {
      sender: 'user',
      text: queryText,
    });

    setMessages((prev) => [...prev, userMsg]);
    setInputText('');

    setTimeout(() => {
      // 0. Handle Loading & Error States
      if (isLoadingProducts && availableProducts.length === 0) {
        const loadingReply: ChatMessage = {
          id: `bot-load-${Date.now()}`,
          sender: 'bot',
          text: 'Connecting to our live store inventory... Please ask again in just a moment!',
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, loadingReply]);
        return;
      }

      if (loadError && availableProducts.length === 0) {
        const errorReply: ChatMessage = {
          id: `bot-err-${Date.now()}`,
          sender: 'bot',
          text: 'We are currently unable to reach the store catalogue. Please check your internet connection or browse our shop directly.',
          suggestionPills: ['View Cart', 'Checkout'],
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, errorReply]);
        return;
      }

      const q = queryText.toLowerCase().trim();

      // 0. CORPORATE GIFTING QUERY
      if (q.includes('corporate') || q.includes('gifting') || q.includes('bulk gift') || q.includes('hamper')) {
        const botReply: ChatMessage = {
          id: `bot-${Date.now()}`,
          sender: 'bot',
          categoryTitle: 'Corporate Gifting Solutions',
          text: 'At Rainbow Enterprises and Veyr Organics, we craft purposeful corporate wellness hampers tailored to your team scale, occasion, and brand identity.\n\nOur solutions feature handcrafted wooden sliding boxes, rare forest honeys, bilona ghee, and wellness teas with pan-India doorstep dispatch.\n\nEvery order is bespoke and priced on request based on quantity and custom packaging. Visit our Corporate Gifting page to submit a requirement or connect with our gifting desk.',
          suggestionPills: ['Corporate Gifting', 'Checkout', 'Cold Pressed Oils'],
          timestamp: new Date(),
        };

        setMessages((prev) => [...prev, botReply]);
        setActiveSuggestions(['Corporate Gifting', 'Checkout', 'Cold Pressed Oils']);
        return;
      }

      // 1. SPECIFIC COCONUT OIL QUERY -> Direct Size Selector Card
      if (q.includes('cold pressed coconut') || q === 'coconut oil' || q.includes('coconut oil')) {
        const coconutProduct = resolveCoconutOilRecommendation(availableProducts);

        if (coconutProduct) {
          const variants = getVariantsForProduct(coconutProduct, availableProducts);

          const botReply: ChatMessage = {
            id: `bot-${Date.now()}`,
            sender: 'bot',
            categoryTitle: 'Cold Pressed Coconut Oil',
            activeSelectorProduct: {
              product: coconutProduct,
              variants,
              selectedSize: variants[0]?.size || coconutProduct.weight,
            },
            suggestionPills: ['Checkout', 'Cold Pressed Gingelly Oil', 'Pure Desi Cow Ghee'],
            timestamp: new Date(),
          };

          setMessages((prev) => [...prev, botReply]);
          setActiveSuggestions(['Checkout', 'Cold Pressed Gingelly Oil', 'Pure Desi Cow Ghee']);
          return;
        }

        const unavailableReply: ChatMessage = {
          id: `bot-${Date.now()}`,
          sender: 'bot',
          text: 'Cold Pressed Coconut Oil is currently out of stock or unavailable. Please check back soon or explore our other pure products.',
          suggestionPills: ['Cold Pressed Oils', 'Desi Cow Ghee', 'Pure Honey in India'],
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, unavailableReply]);
        setActiveSuggestions(['Cold Pressed Oils', 'Desi Cow Ghee', 'Pure Honey in India']);
        return;
      }

      // 2. DESI COW GHEE QUERY -> Show Cow Ghee & Pure Desi Cow Ghee
      if (q.includes('ghee') || q.includes('desi cow') || q.includes('a2') || q.includes('bilona')) {
        const gheeProducts = resolveGheeRecommendations(availableProducts);

        if (gheeProducts.length === 0) {
          const unavailableReply: ChatMessage = {
            id: `bot-${Date.now()}`,
            sender: 'bot',
            text: 'Our Desi Cow Ghee varieties are currently out of stock or unavailable. Please check back soon or explore our other pure traditional products.',
            suggestionPills: ['Cold Pressed Oils', 'Pure Honey in India', 'Ancient Millets'],
            timestamp: new Date(),
          };
          setMessages((prev) => [...prev, unavailableReply]);
          setActiveSuggestions(['Cold Pressed Oils', 'Pure Honey in India', 'Ancient Millets']);
          return;
        }

        const primaryGhee = gheeProducts[0];
        const botReply: ChatMessage = {
          id: `bot-${Date.now()}`,
          sender: 'bot',
          categoryTitle: 'Desi Cow Ghee',
          products: gheeProducts,
          text: 'Both Veyr Organics Cow Ghee and Pure Desi Cow Ghee offer traditional Bilona-method preparation with an aromatic, smooth texture that supports digestion and skin health. They provide authentic culinary purity and rich natural nutrition.',
          actionButton: primaryGhee
            ? {
                label: 'Add to cart',
                action: 'add-ghee-to-cart',
                product: primaryGhee,
              }
            : undefined,
          suggestionPills: ['Checkout', 'Cold Pressed Oils', 'Pure Honey in India'],
          timestamp: new Date(),
        };

        setMessages((prev) => [...prev, botReply]);
        setActiveSuggestions(['Checkout', 'Cold Pressed Oils', 'Pure Honey in India']);
        return;
      }

      // 3. COLD PRESSED OILS QUERY -> Show distinct unique oils
      if (q.includes('oil') || q.includes('gingelly') || q.includes('groundnut') || q.includes('nallennai') || q.includes('sesame') || q.includes('marachekku') || q.includes('wood pressed')) {
        const oilNames = ['Gingelly Oil', 'Groundnut Oil', 'Coconut Oil', 'Virgin Coconut Oil'];
        let oilProducts = oilNames
          .map((name) => availableProducts.find((p) => p.name.toLowerCase() === name.toLowerCase()))
          .filter(Boolean) as Product[];

        if (oilProducts.length === 0) {
          oilProducts = getUniqueProducts(
            availableProducts.filter((p) => p.name.toLowerCase().includes('oil'))
          ).slice(0, 4);
        }

        if (oilProducts.length === 0) {
          const unavailableReply: ChatMessage = {
            id: `bot-${Date.now()}`,
            sender: 'bot',
            text: 'Our Cold Pressed Oils are currently out of stock or unavailable. Please check back soon or explore our other pure traditional products.',
            suggestionPills: ['Desi Cow Ghee', 'Pure Honey in India', 'Ancient Millets'],
            timestamp: new Date(),
          };
          setMessages((prev) => [...prev, unavailableReply]);
          setActiveSuggestions(['Desi Cow Ghee', 'Pure Honey in India', 'Ancient Millets']);
          return;
        }

        const botReply: ChatMessage = {
          id: `bot-${Date.now()}`,
          sender: 'bot',
          categoryTitle: 'Cold Pressed Oils',
          products: oilProducts,
          text: 'Our oils are slowly crushed in traditional wooden Marachekku mills under 35°C without applying artificial heat. This preserves 95% of active Vitamin E, natural phytosterols, and pure aroma with zero petroleum hexane solvents.',
          suggestionPills: ['Checkout', 'Desi Cow Ghee', 'Pure Honey in India'],
          timestamp: new Date(),
        };

        setMessages((prev) => [...prev, botReply]);
        setActiveSuggestions(['Checkout', 'Desi Cow Ghee', 'Pure Honey in India']);
        return;
      }

      // 4. HONEY QUERY -> Show distinct honeys
      if (q.includes('honey') || q.includes('then') || q.includes('siru') || q.includes('kombu') || q.includes('cave honey') || q.includes('mountain honey')) {
        const honeyNames = ['Mountain Honey', 'Cave Honey', 'Siru Honey', 'Rose Petals in Honey'];
        let honeyProducts = honeyNames
          .map((name) => availableProducts.find((p) => p.name.toLowerCase() === name.toLowerCase()))
          .filter(Boolean) as Product[];

        if (honeyProducts.length === 0) {
          honeyProducts = getUniqueProducts(
            availableProducts.filter((p) => p.name.toLowerCase().includes('honey'))
          ).slice(0, 4);
        }

        if (honeyProducts.length === 0) {
          const unavailableReply: ChatMessage = {
            id: `bot-${Date.now()}`,
            sender: 'bot',
            text: 'Our Pure Forest Honeys are currently out of stock or unavailable. Please check back soon or explore our other pure traditional products.',
            suggestionPills: ['Cold Pressed Oils', 'Desi Cow Ghee', 'Ancient Millets'],
            timestamp: new Date(),
          };
          setMessages((prev) => [...prev, unavailableReply]);
          setActiveSuggestions(['Cold Pressed Oils', 'Desi Cow Ghee', 'Ancient Millets']);
          return;
        }

        const botReply: ChatMessage = {
          id: `bot-${Date.now()}`,
          sender: 'bot',
          categoryTitle: 'Pure Forest Honeys',
          products: honeyProducts,
          text: 'Raw, unpasteurized honey ethically gathered from mountain caves and deep reserve forests. It retains live pollens and antibacterial bio-enzymes that are naturally preserved without added corn or rice syrups.',
          suggestionPills: ['Checkout', 'Cold Pressed Oils', 'Ancient Millets'],
          timestamp: new Date(),
        };

        setMessages((prev) => [...prev, botReply]);
        setActiveSuggestions(['Checkout', 'Cold Pressed Oils', 'Ancient Millets']);
        return;
      }

      // 5. ANCIENT MILLETS & RICE
      if (q.includes('millet') || q.includes('rice') || q.includes('kavuni') || q.includes('samba') || q.includes('ragi') || q.includes('grain')) {
        const grains = ['Black Kavuni', 'Finger Millet', 'Kodo Millet', 'Foxtail Millet'];
        let grainProducts = grains
          .map((name) => availableProducts.find((p) => p.name.toLowerCase() === name.toLowerCase()))
          .filter(Boolean) as Product[];

        if (grainProducts.length === 0) {
          grainProducts = getUniqueProducts(
            availableProducts.filter(
              (p) =>
                p.name.toLowerCase().includes('millet') ||
                p.name.toLowerCase().includes('kavuni') ||
                p.name.toLowerCase().includes('rice')
            )
          ).slice(0, 4);
        }

        if (grainProducts.length === 0) {
          const unavailableReply: ChatMessage = {
            id: `bot-${Date.now()}`,
            sender: 'bot',
            text: 'Our Ancient Millets & Heritage Rice selections are currently out of stock or unavailable. Please check back soon or explore our other pure traditional products.',
            suggestionPills: ['Cold Pressed Oils', 'Desi Cow Ghee', 'Pure Honey in India'],
            timestamp: new Date(),
          };
          setMessages((prev) => [...prev, unavailableReply]);
          setActiveSuggestions(['Cold Pressed Oils', 'Desi Cow Ghee', 'Pure Honey in India']);
          return;
        }

        const botReply: ChatMessage = {
          id: `bot-${Date.now()}`,
          sender: 'bot',
          categoryTitle: 'Ancient Millets & Heritage Rice',
          products: grainProducts,
          text: 'Grown sustainably on traditional native soil, our heritage rices and unpolished millets provide slow-release complex carbohydrates, essential dietary fiber, and natural minerals for digestive health.',
          suggestionPills: ['Checkout', 'Cold Pressed Oils', 'Desi Cow Ghee'],
          timestamp: new Date(),
        };

        setMessages((prev) => [...prev, botReply]);
        setActiveSuggestions(['Checkout', 'Cold Pressed Oils', 'Desi Cow Ghee']);
        return;
      }

      // 6. GENERAL SEARCH (Deduplicated unique products from live catalogue)
      const rawMatches = availableProducts.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (p.description && p.description.toLowerCase().includes(q)) ||
          p.slug.toLowerCase().includes(q)
      );

      const uniqueMatches = getUniqueProducts(rawMatches).slice(0, 3);

      const fallbackReply: ChatMessage = {
        id: `bot-${Date.now()}`,
        sender: 'bot',
        categoryTitle: uniqueMatches.length > 0 ? 'Related Products' : undefined,
        products: uniqueMatches.length > 0 ? uniqueMatches : undefined,
        text:
          uniqueMatches.length > 0
            ? `Here are authentic products from our catalog matching "${queryText}":`
            : `I can help you explore our traditional Wood Pressed Oils, Pure Desi Cow Ghee, Wild Mountain Honeys, and Ancient Millets. What would you like to know more about?`,
        suggestionPills: ['Checkout', 'Desi Cow Ghee', 'Cold Pressed Oils', 'Pure Honey in India'],
        timestamp: new Date(),
      };

      setMessages((prev) => [...prev, fallbackReply]);
      setActiveSuggestions(['Checkout', 'Desi Cow Ghee', 'Cold Pressed Oils', 'Pure Honey in India']);
    }, 450);
  };

  return (
    <>
      {/* ═══════════════════════════════════════════════════════════════
          FLOATING TRIGGER BUTTON (Bottom-Right)
      ═══════════════════════════════════════════════════════════════ */}
      {!isOpen && (
        <button
          onClick={() => setIsOpen(true)}
          className="fixed bottom-4 right-4 sm:bottom-6 sm:right-6 z-40 flex items-center gap-2 sm:gap-2.5 bg-[#18181b] hover:bg-black text-white px-3.5 py-2.5 sm:px-4 sm:py-3 rounded-full shadow-2xl border border-white/20 transition-all duration-300 hover:scale-105 cursor-pointer group"
          aria-label="Open AI Shopping Assistant"
        >
          <div className="w-7 h-7 rounded-full bg-white text-black flex items-center justify-center flex-shrink-0 group-hover:rotate-12 transition-transform">
            <Sparkles className="h-4 w-4 fill-current" />
          </div>
          <span className="text-xs font-black tracking-wide uppercase pr-1">
            Roots Veyr AI
          </span>
          {cartCount > 0 && (
            <span className="bg-amber-400 text-black text-[10px] font-black px-2 py-0.5 rounded-full shadow">
              {cartCount}
            </span>
          )}
        </button>
      )}

      {/* ═══════════════════════════════════════════════════════════════
          CHATBOT DIALOG WINDOW
      ═══════════════════════════════════════════════════════════════ */}
      {isOpen && (
        <div
          className={`fixed z-[60] bg-[#1c1c1e] text-white shadow-2xl border border-white/10 flex flex-col transition-all duration-300 ease-out overflow-hidden ${
            isExpanded
              ? 'inset-3 sm:inset-10 md:inset-x-20 md:inset-y-10 rounded-2xl'
              : 'bottom-3 left-3 right-3 sm:left-auto sm:bottom-4 sm:right-6 sm:w-[420px] sm:max-w-[94vw] h-[640px] max-h-[85vh] rounded-3xl'
          }`}
        >
          {/* ── Top Header ── */}
          <div className="flex items-center justify-between px-4 py-3 bg-[#18181b] border-b border-white/10 flex-shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-7 h-7 rounded-full bg-white text-black flex items-center justify-center flex-shrink-0 shadow-sm">
                <Sparkles className="h-4 w-4 fill-current" />
              </div>
              <span className="font-extrabold text-xs sm:text-sm tracking-wide uppercase truncate text-white">
                Roots Veyr Online AI
              </span>
            </div>

            {/* Header Controls */}
            <div className="flex items-center gap-1.5 text-gray-300">
              {/* Cart Quick Link */}
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  router.push('/cart');
                }}
                aria-label={`View shopping cart (${cartCount} ${cartCount === 1 ? 'item' : 'items'})`}
                className="relative p-1.5 hover:bg-white/10 rounded-lg transition-colors cursor-pointer"
                title="View Cart"
              >
                <ShoppingCart className="h-4 w-4" />
                {cartCount > 0 && (
                  <span className="absolute -top-1 -right-1 bg-amber-400 text-black text-[9px] font-black w-4 h-4 rounded-full flex items-center justify-center">
                    {cartCount}
                  </span>
                )}
              </button>

              {/* Expand / Minimize */}
              <button
                type="button"
                onClick={() => setIsExpanded(!isExpanded)}
                aria-label={isExpanded ? 'Minimize chat window' : 'Expand chat window'}
                className="p-1.5 hover:bg-white/10 rounded-lg transition-colors cursor-pointer hidden sm:block"
                title={isExpanded ? 'Minimize' : 'Expand'}
              >
                {isExpanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>

              {/* Close Button */}
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                aria-label="Close AI Shopping Assistant"
                className="p-1.5 hover:bg-white/10 rounded-lg transition-colors cursor-pointer"
                title="Close Chat"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* ── Chat Messages Scroll Area ── */}
          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4 scrollbar-thin scrollbar-thumb-white/20">
            {messages.map((msg) => {
              const isBot = msg.sender === 'bot';

              return (
                <div key={msg.id} className={`space-y-3 ${isBot ? 'text-left' : 'text-right'}`}>
                  {/* Category Title Header */}
                  {msg.categoryTitle && (
                    <p className="text-base font-bold text-white tracking-tight pt-1">
                      {msg.categoryTitle}
                    </p>
                  )}

                  {/* ══════════════════════════════════════════════════════
                      EXACT SIZE SELECTOR CARD (DYNAMIC OFFICIAL CATALOG PRICES)
                  ══════════════════════════════════════════════════════ */}
                  {msg.activeSelectorProduct && (
                    (() => {
                      const activeProduct = msg.activeSelectorProduct.product;
                      const variants = msg.activeSelectorProduct.variants;
                      const selectedSize = msg.activeSelectorProduct.selectedSize;
                      const currentVariant =
                        variants.find((v) => v.size === selectedSize) || variants[0];
                      const displayProduct = currentVariant ? currentVariant.product : activeProduct;
                      const currentPrice = displayProduct.price;
                      const rawImage = displayProduct.image_url || activeProduct.image_url || '';
                      const currentImage = rawImage ? encodePublicAssetPath(rawImage) : '';

                      return (
                        <div className="bg-[#202022] rounded-2xl p-4 border border-white/10 shadow-lg space-y-3.5 max-w-[360px]">
                          {/* Product Header Row */}
                          <div className="flex items-center gap-3">
                            <div className="relative w-14 h-14 rounded-xl overflow-hidden bg-black/40 flex-shrink-0 border border-white/10 flex items-center justify-center">
                              {currentImage ? (
                                <Image
                                  src={currentImage}
                                  alt={displayProduct.name}
                                  fill
                                  sizes="56px"
                                  className="object-cover"
                                />
                              ) : (
                                <Sparkles className="h-6 w-6 text-emerald-400" />
                              )}
                            </div>

                            <div className="min-w-0 space-y-0.5">
                              <p className="font-bold text-sm sm:text-base text-white leading-tight truncate">
                                {displayProduct.name}
                              </p>
                              <p className="text-sm font-bold text-white">
                                ₹{currentPrice.toFixed(2)}
                              </p>
                            </div>
                          </div>

                          {/* Size Label */}
                          <p className="text-sm font-bold text-white">Size</p>

                          {/* Size Variant Pills (Dynamic from Database) */}
                          <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
                            {variants.map((v) => {
                              const isSelected = v.size === selectedSize;
                              return (
                                <button
                                  key={v.size}
                                  onClick={() => handleSelectSize(msg.id, v.size)}
                                  className={`px-3.5 py-1.5 rounded-xl text-xs sm:text-sm font-bold transition-all flex-shrink-0 cursor-pointer ${
                                    isSelected
                                      ? 'bg-white text-black font-extrabold shadow-md'
                                      : 'bg-[#2b2b2d] text-white/90 border border-white/20 hover:border-white/50'
                                  }`}
                                >
                                  {v.size}
                                </button>
                              );
                            })}

                            {variants.length > 3 && (
                              <div className="text-white/40 pl-1 flex-shrink-0">
                                <ChevronRight className="h-4 w-4" />
                              </div>
                            )}
                          </div>

                          {/* Confirm Action Button */}
                          <button
                            onClick={() => void handleConfirmSize(msg.id)}
                            disabled={msg.activeSelectorProduct.isConfirmed || isValidatingAdd}
                            className={`w-full py-2.5 rounded-2xl text-sm font-extrabold transition-all cursor-pointer shadow-md flex items-center justify-center gap-1.5 ${
                              msg.activeSelectorProduct.isConfirmed
                                ? 'bg-white/10 text-emerald-400 border border-emerald-500/30 cursor-default'
                                : 'bg-white hover:bg-gray-100 text-black active:scale-[0.99] disabled:opacity-60'
                            }`}
                          >
                            {msg.activeSelectorProduct.isConfirmed ? (
                              <>
                                <Check className="h-4 w-4 text-emerald-400" />
                                <span>Added to Cart</span>
                              </>
                            ) : (
                              <span>Confirm</span>
                            )}
                          </button>
                        </div>
                      );
                    })()
                  )}

                  {/* Standard Product Cards Stack (matching Image 2) */}
                  {msg.products && msg.products.length > 0 && (
                    <div className="space-y-3">
                      {msg.products.map((prod) => {
                        const inCart = isProductInCart(prod);
                        return (
                          <div
                            key={prod.id}
                            className="bg-[#2c2c2e] rounded-2xl p-4 border border-white/5 shadow-md space-y-3"
                          >
                            <div className="flex gap-3.5">
                              {/* Product Thumbnail */}
                              <div className="relative w-20 h-20 sm:w-24 sm:h-24 rounded-xl overflow-hidden bg-black/40 flex-shrink-0 border border-white/10 flex items-center justify-center">
                                {prod.image_url ? (
                                  <Image
                                    src={encodePublicAssetPath(prod.image_url)}
                                    alt={prod.name}
                                    fill
                                    sizes="96px"
                                    className="object-cover"
                                  />
                                ) : (
                                  <Sparkles className="h-7 w-7 text-emerald-400" />
                                )}
                              </div>

                              {/* Info & Action Column */}
                              <div className="flex-1 min-w-0 flex flex-col justify-between py-0.5">
                                <div>
                                  <Link
                                    href={`/shop/${prod.slug}`}
                                    onClick={() => setIsOpen(false)}
                                    className="font-bold text-sm sm:text-base text-white hover:underline block leading-tight truncate"
                                  >
                                    {prod.name}
                                  </Link>
                                  <p className="text-sm font-bold text-white mt-1">
                                    ₹{prod.price.toFixed(2)}
                                  </p>
                                </div>

                                <button
                                  onClick={() => handleOpenSizeSelector(prod)}
                                  className={`w-fit px-4 py-1.5 rounded-full text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow ${
                                    inCart
                                      ? 'bg-white text-black font-extrabold'
                                      : 'bg-white hover:bg-gray-100 text-black'
                                  }`}
                                >
                                  {inCart ? (
                                    <>
                                      <ShoppingCart className="h-3.5 w-3.5" />
                                      <span>In your cart</span>
                                    </>
                                  ) : (
                                    <>
                                      <Plus className="h-3.5 w-3.5" />
                                      <span>Add to cart</span>
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>

                            {/* Full-width description */}
                            <p className="text-xs text-gray-300 leading-relaxed pt-0.5">
                              {prod.description}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Standard Text Bubble */}
                  {msg.text && (
                    <div
                      className={`inline-block text-xs sm:text-sm leading-relaxed p-3.5 rounded-2xl max-w-[92%] whitespace-pre-line ${
                        isBot
                          ? 'bg-transparent text-gray-200 border-none px-0'
                          : 'bg-[#2c2c2e] text-white border border-white/10 rounded-tr-sm ml-auto text-left'
                      }`}
                    >
                      {msg.text}
                    </div>
                  )}

                  {/* Action button below bot text (matching Image 3) */}
                  {msg.actionButton && (
                    <div className="flex justify-end pt-1">
                      <button
                        onClick={() => {
                          if (msg.actionButton?.action === 'add-ghee-to-cart' && msg.actionButton.product) {
                            void handleDirectAddGhee(msg.actionButton.product);
                          } else if (msg.actionButton?.product) {
                            handleOpenSizeSelector(msg.actionButton.product);
                          }
                        }}
                        disabled={isValidatingAdd}
                        className="bg-black hover:bg-black/80 text-white font-bold text-xs sm:text-sm px-5 py-2.5 rounded-xl transition-all shadow cursor-pointer border border-white/20 active:scale-95 disabled:opacity-60"
                      >
                        {msg.actionButton.label}
                      </button>
                    </div>
                  )}

                  {/* "You Might Also Like" Horizontal Carousel */}
                  {msg.crossSellProducts && msg.crossSellProducts.length > 0 && (
                    <div className="space-y-2 pt-2">
                      <p className="text-xs font-black uppercase tracking-wider text-gray-400">
                        You might also like
                      </p>
                      <div className="flex gap-2.5 overflow-x-auto pb-2 scrollbar-none">
                        {msg.crossSellProducts.map((p) => {
                          const inCart = isProductInCart(p);
                          return (
                            <div
                              key={p.id}
                              className="bg-[#2c2c2e] w-[140px] flex-shrink-0 rounded-2xl p-2.5 border border-white/5 space-y-2 relative"
                            >
                              <div className="relative w-full h-24 rounded-xl overflow-hidden bg-black/40 flex items-center justify-center">
                                {p.image_url ? (
                                  <Image
                                    src={encodePublicAssetPath(p.image_url)}
                                    alt={p.name}
                                    fill
                                    sizes="140px"
                                    className="object-cover"
                                  />
                                ) : (
                                  <Sparkles className="h-7 w-7 text-emerald-400" />
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleOpenSizeSelector(p)}
                                  aria-label={`Select size for ${p.name}`}
                                  className="absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-black/75 hover:bg-black text-white flex items-center justify-center shadow cursor-pointer"
                                  title="Add to cart"
                                >
                                  {inCart ? (
                                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                                  ) : (
                                    <Plus className="h-3.5 w-3.5" />
                                  )}
                                </button>
                              </div>

                              <div>
                                <p className="text-[11px] font-bold text-white truncate">{p.name}</p>
                                <p className="text-[10px] font-black text-amber-400">₹{p.price.toFixed(0)}</p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Quick Category Carousel (Initial Screen) */}
            {messages.length === 1 && (
              <div className="space-y-2 pt-2">
                <div className="flex gap-3 overflow-x-auto pb-2 scrollbar-none">
                  {quickCategories.map((cat, idx) => (
                    <button
                      key={idx}
                      onClick={() => handleUserMessage(cat.query)}
                      className="bg-[#2c2c2e] hover:bg-[#38383a] w-[130px] flex-shrink-0 rounded-2xl p-2.5 text-left border border-white/5 transition-all cursor-pointer group"
                    >
                      <div className="relative w-full h-24 rounded-xl overflow-hidden bg-black/40 mb-2">
                        <Image
                          src={encodePublicAssetPath(cat.image)}
                          alt={cat.name}
                          fill
                          sizes="130px"
                          className="object-cover group-hover:scale-105 transition-transform"
                        />
                      </div>
                      <p className="text-xs font-bold text-white leading-tight truncate">
                        {cat.name}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* ── Suggestion Pills Row (Checkout Redirect) ── */}
          {activeSuggestions.length > 0 && (
            <div className="px-4 py-2 bg-[#18181b]/70 flex items-center justify-end gap-2 overflow-x-auto scrollbar-none">
              {activeSuggestions.map((pill, i) => {
                const isCheckout = pill.toLowerCase() === 'checkout';
                return (
                  <button
                    key={i}
                    onClick={() => handleSuggestionClick(pill)}
                    className={`px-4 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer flex-shrink-0 flex items-center gap-1.5 shadow ${
                      isCheckout
                        ? 'bg-white hover:bg-gray-100 text-black font-black scale-102 ring-2 ring-white/20'
                        : 'bg-[#2c2c2e] hover:bg-[#38383a] text-gray-200 border border-white/10'
                    }`}
                  >
                    {isCheckout && <ArrowRight className="h-3 w-3" />}
                    <span>{pill}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* ── Bottom Input Area ── */}
          <div className="p-3 bg-[#18181b] border-t border-white/10 flex-shrink-0">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleUserMessage(inputText);
              }}
              className="flex items-center gap-2 bg-[#2c2c2e] rounded-full px-4 py-2 border border-white/10 focus-within:border-white/30"
            >
              <label htmlFor="chatbot-input" className="sr-only">
                Ask AI Shopping Assistant
              </label>
              <input
                id="chatbot-input"
                type="text"
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                placeholder="Message ROOTS VEYR ONLINE AI..."
                className="flex-1 bg-transparent text-xs sm:text-sm text-white placeholder-gray-400 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!inputText.trim()}
                aria-label="Send chat message"
                className="w-7 h-7 rounded-full bg-white text-black flex items-center justify-center disabled:opacity-40 hover:bg-gray-200 transition-colors cursor-pointer flex-shrink-0"
              >
                <Send className="h-3.5 w-3.5 fill-current" />
              </button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
