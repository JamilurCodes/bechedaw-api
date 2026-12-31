/**
 * Bechedaw development seed — idempotent, development-only.
 *
 * Creates demo accounts through Better Auth's public sign-up endpoint (so
 * passwords are hashed by Better Auth — this script never stores plaintext
 * passwords), then provisions categories, listings, delivered orders with
 * payments/reviews, wishlist entries and notifications.
 *
 * Usage:
 *   1. Start the Next.js app (Better Auth runs there):  cd web && npm run dev
 *   2. Run the seed:                                    cd api && npm run seed
 *
 * Seed data is tagged with `seedKey` fields so it can be identified separately
 * from real marketplace data. Re-running the script updates nothing that
 * already exists and never deletes real data.
 *
 * Credentials come from env vars or are randomly generated and persisted in a
 * git-ignored local file. Passwords are never printed to the terminal or stored
 * in MongoDB in plaintext.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { ObjectId } from "mongodb";
import { closeDatabase, connectToDatabase } from "../src/config/db.js";

const NODE_ENV = process.env.NODE_ENV || "development";
const DB_NAME = (process.env.MONGODB_DB_NAME || process.env.DB_NAME || "bechedaw").trim();
const AUTH_URL = (process.env.CLIENT_URL || process.env.BETTER_AUTH_URL || "http://localhost:3000").replace(/\/+$/, "");
const CURRENCY = (process.env.STRIPE_CURRENCY || process.env.PLATFORM_CURRENCY || "BDT").toUpperCase();

const DEFAULTS = {
  admin: { email: "admin@bechedaw.local", name: "Bechedaw Admin" },
  buyer: { email: "buyer@bechedaw.local", name: "Nadia Rahman" },
  seller: { email: "seller@bechedaw.local", name: "Arif Hossain" },
  pending: { email: "pending@bechedaw.local", name: "Mitu Akter" },
};

const localCredentialsPath = new URL("../.seed-credentials.json", import.meta.url);
let savedLocalCredentials = {};
let generatedLocalCredentials = {};
try {
  const saved = JSON.parse(await readFile(localCredentialsPath, "utf8"));
  savedLocalCredentials = saved.accounts || {};
} catch {
  // First seed run or no prior local credential file.
}

class SeedError extends Error {}

function fail(message) {
  throw new SeedError(message);
}

function validateEnvironment() {
  if (NODE_ENV === "production") {
    fail("Refusing to run: NODE_ENV=production. The seed script only provisions development data.");
  }
  if (/(^|[-_])prod(uction)?($|[-_])/i.test(DB_NAME)) {
    fail(`Refusing to run against database "${DB_NAME}" — it looks like a production database.`);
  }
  if (!process.env.MONGODB_URI) {
    fail("MONGODB_URI is required (set it in api/.env).");
  }
}

/* ------------------------------ Credentials ------------------------------ */

function account(role) {
  const prefix = `SEED_${role.toUpperCase()}`;
  const base = DEFAULTS[role];
  const email = (process.env[`${prefix}_EMAIL`] || base.email).trim().toLowerCase();
  const passwordEnv = process.env[`${prefix}_PASSWORD`];
  let password = passwordEnv;
  let passwordSource = `${prefix}_PASSWORD`;
  if (!password) {
    const saved = savedLocalCredentials[role];
    if (saved?.email === email && saved?.password) {
      password = saved.password;
    } else {
      password = randomBytes(32).toString("base64url");
    }
    generatedLocalCredentials[role] = { email, password };
    passwordSource = "api/.seed-credentials.json";
  }
  const name = (process.env[`${prefix}_NAME`] || base.name).trim();
  const phone = process.env[`${prefix}_PHONE`] || {
    admin: "",
    buyer: "+8801711000001",
    seller: "+8801811000002",
    pending: "+8801911000003",
  }[role];
  const address = process.env[`${prefix}_ADDRESS`] || {
    admin: "",
    buyer: "House 14, Road 7, Dhanmondi, Dhaka 1209",
    seller: "Shop 22, Multiplan Center, Elephant Road, Dhaka 1205",
    pending: "Flat 3B, Road 11, Banani, Dhaka 1213",
  }[role];
  return { email, password, name, phone, address, passwordSource };
}

async function persistGeneratedCredentials() {
  if (Object.keys(generatedLocalCredentials).length === 0) return;
  savedLocalCredentials = { ...savedLocalCredentials, ...generatedLocalCredentials };
  await writeFile(
    localCredentialsPath,
    `${JSON.stringify({ note: "Local development only. Do not commit this file.", accounts: savedLocalCredentials }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

/* --------------------------------- Client -------------------------------- */

let db;

async function signUpThroughBetterAuth({ name, email, password, signupIntent, seedKey }) {
  const existing = await db.collection("users").findOne({ email });
  if (existing) {
    if (existing.seedKey !== seedKey) {
      fail(`Seed email ${email} is already used by a non-seed account. Set a different matching SEED_*_EMAIL and rerun.`);
    }
    return { user: existing, created: false };
  }

  const body = { name, email, password };
  if (signupIntent) body.signupIntent = signupIntent;
  let response;
  try {
    response = await fetch(`${AUTH_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: AUTH_URL },
      body: JSON.stringify(body),
    });
  } catch (error) {
    fail(
      `Could not reach Better Auth at ${AUTH_URL} (${error.message}). Start the web app first (cd web && npm run dev), then re-run the seed.`,
    );
  }
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    // non-JSON response
  }
  if (response.ok) {
    const user = await db.collection("users").findOne({ email });
    if (!user) fail(`Sign-up for ${email} succeeded but the user document was not found in "${DB_NAME}".users.`);
    return { user, created: true };
  }

  const raced = await db.collection("users").findOne({ email });
  if (raced?.seedKey === seedKey) return { user: raced, created: false };
  if (raced) fail(`Seed email ${email} is already used by a non-seed account. Set a different matching SEED_*_EMAIL and rerun.`);
  fail(
    `Better Auth sign-up failed for ${email} (HTTP ${response.status}): ${payload?.message || payload?.error?.message || text.slice(0, 200)}`,
  );
}

async function ensureDatabaseIndexes() {
  // Minimal indexes the seed relies on. Full index management lives in scripts/ensureIndexes.js.
  await db.collection("users").createIndex({ email: 1 }, { unique: true, name: "users_email_unique" }).catch(() => {});
}

/* ---------------------------------- Users -------------------------------- */

async function ensureAccounts() {
  const admin = account("admin");
  const buyer = account("buyer");
  const seller = account("seller");
  const pending = account("pending");
  // Persist generated credentials before the first network/database write so an
  // interrupted seed can be safely resumed with the same passwords.
  await persistGeneratedCredentials();

  const adminSignup = await signUpThroughBetterAuth({ ...admin, seedKey: "seed:user:admin" });
  await db.collection("users").updateOne(
    { _id: adminSignup.user._id },
    {
      $set: {
        role: "admin",
        seedKey: "seed:user:admin",
        sellerStatus: null,
        isBanned: false,
        emailVerified: true,
        ...(admin.phone ? { phone: admin.phone } : {}),
        ...(admin.address ? { address: admin.address } : {}),
        updatedAt: new Date(),
      },
    },
  );

  const buyerSignup = await signUpThroughBetterAuth({ ...buyer, seedKey: "seed:user:buyer" });
  await db.collection("users").updateOne(
    { _id: buyerSignup.user._id },
    {
      $set: {
        role: "user",
        seedKey: "seed:user:buyer",
        sellerStatus: null,
        isBanned: false,
        emailVerified: true,
        phone: buyer.phone,
        address: buyer.address,
        updatedAt: new Date(),
      },
    },
  );

  // Approved seller: sign up as a regular buyer, then promote (simulates an approved application).
  const sellerSignup = await signUpThroughBetterAuth({ ...seller, seedKey: "seed:user:seller" });
  await db.collection("users").updateOne(
    { _id: sellerSignup.user._id },
    {
      $set: {
        role: "seller",
        seedKey: "seed:user:seller",
        sellerStatus: "approved",
        isBanned: false,
        emailVerified: true,
        phone: seller.phone,
        address: seller.address,
        businessName: "Arif's Gadget Hub",
        businessDescription:
          "Pre-owned phones, laptops, cameras and gaming gear, tested and graded honestly in Dhaka since 2019.",
        updatedAt: new Date(),
      },
    },
  );

  // Pending seller with a pending application and a private verification document.
  const pendingSignup = await signUpThroughBetterAuth({ ...pending, signupIntent: "sell", seedKey: "seed:user:pending" });
  await db.collection("users").updateOne(
    { _id: pendingSignup.user._id },
    {
      $set: {
        role: "seller",
        seedKey: "seed:user:pending",
        sellerStatus: "pending",
        isBanned: false,
        emailVerified: true,
        phone: pending.phone,
        address: pending.address,
        businessName: "Mitu's Book Nook",
        businessDescription: "Curated academic books, IELTS guides and pre-loved Kindles for students in Dhaka.",
        updatedAt: new Date(),
      },
    },
  );

  // Seed a small real PDF for the pending application (stored privately, outside the web root).
  let application = await db.collection("sellerApplications").findOne({ userId: String(pendingSignup.user._id), seedKey: "seed:application:pending" });
  if (!application) {
    let upload = await db.collection("privateUploads").findOne({ ownerId: String(pendingSignup.user._id), purpose: "seller-document", seedKey: "seed:document:pending" });
    if (!upload) {
      const { privateStorage } = await import("../src/services/privateStorage.js");
      const pdf = Buffer.from(
        "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
          "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 120]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n" +
          "4 0 obj<</Length 74>>stream\nBT /F1 14 Tf 24 64 Td (Bechedaw seed document - Mitu's Book Nook) Tj ET\nendstream endobj\n" +
          "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
      );
      const storageKey = await privateStorage.save(pdf, "pdf");
      const doc = {
        ownerId: String(pendingSignup.user._id),
        purpose: "seller-document",
        storageKey,
        originalName: "nid-verification-seed.pdf",
        mimeType: "application/pdf",
        size: pdf.length,
        createdAt: new Date(),
        seedKey: "seed:document:pending",
      };
      const inserted = await db.collection("privateUploads").insertOne(doc);
      upload = { ...doc, _id: inserted.insertedId };
    }
    const now = new Date();
    const appDoc = {
      userId: String(pendingSignup.user._id),
      businessName: "Mitu's Book Nook",
      businessDescription: pendingSignup.user.businessDescription || "Curated academic books, IELTS guides and pre-loved Kindles.",
      documentId: upload._id,
      status: "pending",
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: "",
      createdAt: now,
      updatedAt: now,
      seedKey: "seed:application:pending",
    };
    await db.collection("sellerApplications").insertOne(appDoc);
  }

  // Reload users (ids are stable).
  const users = {};
  for (const [key, email] of [
    ["admin", admin.email],
    ["buyer", buyer.email],
    ["seller", seller.email],
    ["pending", pending.email],
  ]) {
    users[key] = await db.collection("users").findOne({ email });
  }

  return {
    users,
    credentials: [
      { label: "Admin", email: admin.email, passwordSource: admin.passwordSource },
      { label: "Buyer", email: buyer.email, passwordSource: buyer.passwordSource },
      { label: "Approved seller", email: seller.email, passwordSource: seller.passwordSource },
      { label: "Pending seller", email: pending.email, passwordSource: pending.passwordSource },
    ],
  };
}

/* ------------------------------- Categories ------------------------------ */

const img = (id) => `https://images.unsplash.com/photo-${id}?auto=format&fit=crop&w=1200&q=80`;

const CATEGORIES = [
  {
    slug: "phones-tablets",
    name: "Phones & Tablets",
    description: "Smartphones, tablets and accessories from verified sellers.",
    image: img("1511707171634-5f897ff02aa9"),
  },
  {
    slug: "laptops-computers",
    name: "Laptops & Computers",
    description: "Laptops, desktops and computer parts for study, work and play.",
    image: img("1496181133206-80ce9b88a853"),
  },
  {
    slug: "cameras-audio",
    name: "Cameras & Audio",
    description: "Mirrorless and DSLR cameras, lenses, headphones and speakers.",
    image: img("1516035069371-29a1b244cc32"),
  },
  {
    slug: "furniture-home",
    name: "Furniture & Home",
    description: "Sofas, beds, dining sets and home office furniture.",
    image: img("1555041469-a586c61ea9bc"),
  },
  {
    slug: "fashion-accessories",
    name: "Fashion & Accessories",
    description: "Sneakers, watches, bags and everyday style finds.",
    image: img("1523275335684-37898b6baf30"),
  },
  {
    slug: "books-education",
    name: "Books & Education",
    description: "Textbooks, exam prep, novels and e-readers.",
    image: img("1512820790803-83ca734da794"),
  },
  {
    slug: "sports-outdoors",
    name: "Sports & Outdoors",
    description: "Fitness gear, bicycles, balls and outdoor equipment.",
    image: img("1571902943202-507ec2618e8f"),
  },
  {
    slug: "gaming",
    name: "Gaming",
    description: "Consoles, controllers, headsets and PC gaming peripherals.",
    image: img("1606144042614-b2417e99c4e3"),
  },
];

async function ensureCategories() {
  const map = new Map();
  for (const category of CATEGORIES) {
    const seedKey = `seed:category:${category.slug}`;
    const existing = await db.collection("categories").findOne({ slug: category.slug });
    if (existing && existing.seedKey !== seedKey) {
      // Do not repurpose a real category just because it has the same slug.
      map.set(category.slug, existing);
      continue;
    }

    const now = new Date();
    if (!existing) {
      const doc = {
        ...category,
        seedKey,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
      const inserted = await db.collection("categories").insertOne(doc);
      map.set(category.slug, { ...doc, _id: inserted.insertedId });
      continue;
    }

    await db.collection("categories").updateOne(
      { _id: existing._id, seedKey },
      { $set: { name: category.name, description: category.description, image: category.image, isActive: true, updatedAt: now } },
    );
    map.set(category.slug, await db.collection("categories").findOne({ _id: existing._id }));
  }
  return map;
}

/* -------------------------------- Listings ------------------------------- */

const LISTINGS = [
  // Phones & Tablets
  {
    slug: "iphone-13-128gb-midnight",
    title: "iPhone 13 128GB — Midnight, with box and cable",
    category: "phones-tablets",
    condition: "like-new",
    price: 62500,
    location: "Dhanmondi, Dhaka",
    images: ["1511707171634-5f897ff02aa9", "1592750475338-74b7b21085ab"],
    views: 412,
    featured: true,
    description:
      "Bought in early 2024 and always kept in a case with a screen protector. Battery health is 89%, Face ID and all cameras work perfectly. Comes with the original box, paperwork and a USB-C cable. No scratches on the screen or frame — inspection welcome in Dhanmondi.",
  },
  {
    slug: "galaxy-s22-ultra-256gb",
    title: "Samsung Galaxy S22 Ultra 256GB — Burgundy",
    category: "phones-tablets",
    condition: "used",
    price: 54500,
    location: "Agrabad, Chattogram",
    images: ["1510557880182-3d4d3cba35a5", "1580910051074-3eb694886505"],
    views: 287,
    description:
      "Well cared for S22 Ultra with the S-Pen. Minor scuff on the bottom corner (see photo) but the display is flawless. Battery holds a full day of normal use. Factory unlocked, works with all local networks. Includes a clear case and a 45W charger.",
  },
  {
    slug: "ipad-air-5-64gb-blue",
    title: "iPad Air (5th Gen) 64GB Wi-Fi — Blue",
    category: "phones-tablets",
    condition: "refurbished",
    price: 48000,
    location: "Gulshan, Dhaka",
    images: ["1580910051074-3eb694886505", "1592750475338-74b7b21085ab"],
    views: 198,
    description:
      "Professionally refurbished by an Apple-authorised workshop: new battery and fresh screen glass. M1 chip, 10.9-inch Liquid Retina display, runs iPadOS 18 smoothly. Comes with a tempered glass installed and a 30-day seller warranty. Apple Pencil not included.",
  },
  {
    slug: "pixel-7a-128gb-sea",
    title: "Google Pixel 7a 128GB — Sea (unlocked)",
    category: "phones-tablets",
    condition: "used",
    price: 38500,
    location: "Zindabazar, Sylhet",
    images: ["1592750475338-74b7b21085ab", "1510557880182-3d4d3cba35a5"],
    views: 156,
    description:
      "Excellent camera phone in great working order. Small hairline scratch on the back panel, screen is clean. Battery health above 90%. Comes with two cases and the original charger. Selling because I upgraded to a newer Pixel.",
  },

  // Laptops & Computers
  {
    slug: "macbook-air-m1-8-256",
    title: "MacBook Air M1 13-inch — 8GB RAM, 256GB SSD",
    category: "laptops-computers",
    condition: "like-new",
    price: 82000,
    location: "Banani, Dhaka",
    images: ["1496181133206-80ce9b88a853", "1517336714731-489689fd1ca8"],
    views: 534,
    featured: true,
    description:
      "Space Grey MacBook Air M1 with only 74 charge cycles. No dents, no scratches, keyboard and trackpad like new. Will be reset and signed out of iCloud before handover. Includes original 30W charger and box. Perfect for students and remote workers.",
  },
  {
    slug: "dell-xps-13-9310-i7",
    title: "Dell XPS 13 9310 — i7-1185G7, 16GB RAM, 512GB SSD",
    category: "laptops-computers",
    condition: "used",
    price: 71500,
    location: "Uttara, Dhaka",
    images: ["1517336714731-489689fd1ca8", "1498050108023-c5249f4df085"],
    views: 301,
    description:
      "13.4-inch InfinityEdge touch display, beautifully sharp. Windows 11 Pro activated with a fresh install. Battery lasts around 6 hours of mixed use. One tiny scuff on the lid. Ships with the original 65W USB-C adapter and a sleeve.",
  },
  {
    slug: "thinkpad-x1-carbon-gen9",
    title: "Lenovo ThinkPad X1 Carbon Gen 9 — i7, 16GB, 512GB",
    category: "laptops-computers",
    condition: "refurbished",
    price: 64000,
    location: "Khulshi, Chattogram",
    images: ["1593642632823-8f785ba67e45", "1496181133206-80ce9b88a853"],
    views: 245,
    description:
      "Imported refurbished unit in grade A condition. New battery installed, all ports and the backlit keyboard tested. Ships with a 65W charger and a 15-day seller warranty. Ideal lightweight workhorse for developers and writers.",
  },
  {
    slug: "asus-tuf-f15-rtx-3050",
    title: "ASUS TUF Gaming F15 — i5-11400H, RTX 3050, 16GB RAM",
    category: "laptops-computers",
    condition: "used",
    price: 78500,
    location: "Sonadanga, Khulna",
    images: ["1498050108023-c5249f4df085", "1541807084-5c52b6b3adef"],
    views: 317,
    description:
      "Bought in 2023 for university and light gaming. Handles Valorant, Dota 2 and most AAA titles at medium settings. 144Hz screen has no dead pixels. Fan was cleaned last month. Comes with the original 180W adapter and a cooling pad.",
  },

  // Cameras & Audio
  {
    slug: "sony-a6400-body",
    title: "Sony Alpha a6400 Mirrorless Camera (Body)",
    category: "cameras-audio",
    condition: "like-new",
    price: 89000,
    location: "Gulshan, Dhaka",
    images: ["1516035069371-29a1b244cc32", "1505740420928-5e560c06d30e"],
    views: 368,
    featured: true,
    description:
      "Shutter count is under 4,000. Sensor is spotless, EVF and tilting screen are clean. Includes two original batteries, charger, strap and the box. Great for vlogging and travel photography with real-time eye autofocus. Body only — lenses sold separately.",
  },
  {
    slug: "sony-wh1000xm4",
    title: "Sony WH-1000XM4 Wireless Noise Cancelling Headphones",
    category: "cameras-audio",
    condition: "used",
    price: 21500,
    location: "Dhanmondi, Dhaka",
    images: ["1505740420928-5e560c06d30e", "1484704849700-f032a568e944"],
    views: 221,
    description:
      "Superb noise cancelling for commuting and study. Ear pads were replaced with genuine Sony pads three months ago. Battery still gives around 28 hours with ANC on. Includes the hard carry case, audio cable and charging cable.",
  },
  {
    slug: "canon-eos-200d-kit",
    title: "Canon EOS 200D DSLR with 18-55mm Kit Lens",
    category: "cameras-audio",
    condition: "used",
    price: 42000,
    location: "Shaheb Bazar, Rajshahi",
    images: ["1516035069371-29a1b244cc32", "1546868871-7041f2a55e12"],
    views: 174,
    description:
      "Beginner-friendly DSLR that has served me well for family events. Around 9,000 shutter actuations. Lens glass is clear with no fungus. Includes original battery, charger, neck strap, 32GB SD card and a small camera bag.",
  },
  {
    slug: "jbl-flip-6",
    title: "JBL Flip 6 Bluetooth Speaker — Black",
    category: "cameras-audio",
    condition: "used",
    price: 9500,
    location: "Mirpur, Dhaka",
    images: ["1484704849700-f032a568e944", "1546868871-7041f2a55e12"],
    views: 142,
    description:
      "Loud, waterproof portable speaker with great bass for its size. Used indoors mostly, so the grille is clean and the rubber ends show only light wear. Battery lasts about 9 hours. USB-C charging cable included.",
  },

  // Furniture & Home
  {
    slug: "l-shaped-sofa-charcoal",
    title: "L-Shaped Fabric Sofa — 5 Seater, Charcoal Grey",
    category: "furniture-home",
    condition: "used",
    price: 32000,
    location: "Bashundhara R/A, Dhaka",
    images: ["1555041469-a586c61ea9bc", "1567016432779-094069958ea5"],
    views: 389,
    featured: true,
    description:
      "Very comfortable five-seater L-shaped sofa with removable, washable covers. No tears, stains or sagging cushions. Two years old, moving abroad so it must go. Buyer arranges pickup from Bashundhara R/A; I can help load it onto a van.",
  },
  {
    slug: "sheesham-dining-table-6-seater",
    title: "Solid Sheesham Wood Dining Table — 6 Seater",
    category: "furniture-home",
    condition: "used",
    price: 45000,
    location: "Khulshi, Chattogram",
    images: ["1567016432779-094069958ea5", "1586023492125-27b2c045efd7"],
    views: 203,
    description:
      "Heavy, solid Sheesham wood table with six matching chairs. Polished last year, only faint usage marks on the tabletop. Chairs have sturdy cane-work backs. Local delivery inside Chattogram can be arranged for an extra charge.",
  },
  {
    slug: "ergonomic-mesh-office-chair",
    title: "Ergonomic Mesh Office Chair with Lumbar Support",
    category: "furniture-home",
    condition: "like-new",
    price: 12500,
    location: "Banani, Dhaka",
    images: ["1586023492125-27b2c045efd7", "1503602642458-232111445657"],
    views: 267,
    description:
      "Adjustable headrest, 3D armrests, tilt lock and breathable mesh back. Bought six months ago but I switched to a standing desk. Gas lift is firm, castors roll smoothly. Original assembly tools and instruction sheet included.",
  },
  {
    slug: "queen-bed-frame-walnut",
    title: "Queen Size Bed Frame with Storage — Walnut Finish",
    category: "furniture-home",
    condition: "used",
    price: 28500,
    location: "Mirpur, Dhaka",
    images: ["1503602642458-232111445657", "1555041469-a586c61ea9bc"],
    views: 187,
    description:
      "Sturdy queen bed with hydraulic storage under the mattress. Solid wood frame with a walnut laminate finish. Mattress not included. Springs and hydraulic lift work like new. Pickup from Mirpur DOHS or buyer pays for delivery.",
  },

  // Fashion & Accessories
  {
    slug: "nike-pegasus-39-uk9",
    title: "Nike Air Zoom Pegasus 39 — UK 9, barely worn",
    category: "fashion-accessories",
    condition: "like-new",
    price: 8900,
    location: "Dhanmondi, Dhaka",
    images: ["1542291026-7eec264c27ff", "1595950653106-6c9ebd614d3a"],
    views: 232,
    featured: true,
    description:
      "Genuine pair bought from the Nike outlet in Dhaka. Worn only three times indoors at the gym, so the soles are almost new. Size UK 9 / EU 44. Cleaned and comes with the original box. No swaps, cash or bKash on delivery.",
  },
  {
    slug: "fossil-gen5-smartwatch",
    title: "Fossil Gen 5 Smartwatch — Black, 44mm",
    category: "fashion-accessories",
    condition: "used",
    price: 14500,
    location: "Gulshan, Dhaka",
    images: ["1523275335684-37898b6baf30", "1546868871-7041f2a55e12"],
    views: 168,
    description:
      "Wear OS smartwatch with heart-rate tracking, GPS and speaker for calls. Screen has no scratches and the stainless steel case looks sharp. New 22mm silicone strap fitted. Battery needs a nightly charge, as expected for this model.",
  },
  {
    slug: "herschel-little-america-backpack",
    title: "Herschel Little America Backpack — 25L, Navy",
    category: "fashion-accessories",
    condition: "like-new",
    price: 7200,
    location: "Uttara, Dhaka",
    images: ["1553062407-98eeb64c6a62", "1542291026-7eec264c27ff"],
    views: 149,
    description:
      "Classic Herschel backpack with padded 15-inch laptop sleeve and magnetic strap closures. Used for one semester only. Zips, lining and straps are in excellent condition. Great for daily commuting or short trips.",
  },
  {
    slug: "adidas-ultraboost-22-uk10",
    title: "Adidas Ultraboost 22 — UK 10, Core Black",
    category: "fashion-accessories",
    condition: "used",
    price: 7500,
    location: "Agrabad, Chattogram",
    images: ["1595950653106-6c9ebd614d3a", "1542291026-7eec264c27ff"],
    views: 131,
    description:
      "Very comfortable runners with plenty of life left in the Boost midsole. Some normal wear on the outsole. Cleaned and ready to wear. True to size UK 10. Comes with a spare set of laces.",
  },

  // Books & Education
  {
    slug: "hsc-physics-complete-set",
    title: "HSC Physics 1st & 2nd Paper — Complete Set (2024 Edition)",
    category: "books-education",
    condition: "used",
    price: 950,
    location: "Nilkhet, Dhaka",
    images: ["1512820790803-83ca734da794", "1495446815901-a7297e633e8d"],
    views: 94,
    description:
      "Both papers of the 2024 HSC Physics textbook plus the practical notebook. A few pencil notes and underlined formulas in the first three chapters, otherwise very clean. No missing or torn pages. Great value for this year's examinees.",
  },
  {
    slug: "cambridge-ielts-15-18",
    title: "Cambridge IELTS Academic 15–18 with Audio",
    category: "books-education",
    condition: "like-new",
    price: 1800,
    location: "Dhanmondi, Dhaka",
    images: ["1495446815901-a7297e633e8d", "1544947950-fa07a98d237f"],
    views: 121,
    description:
      "Four authentic practice test books with listening audio access codes. Only book 15 has answers written in pencil for the first two tests; 16–18 are untouched. Perfect for anyone preparing for IELTS Academic this year.",
  },
  {
    slug: "clean-code-pragmatic-bundle",
    title: "Clean Code & The Pragmatic Programmer — Paperback Bundle",
    category: "books-education",
    condition: "used",
    price: 2200,
    location: "Uttara, Dhaka",
    images: ["1544947950-fa07a98d237f", "1512820790803-83ca734da794"],
    views: 108,
    description:
      "Two must-read software engineering books in good condition. Spines are intact, no water damage; a handful of margin notes in pencil. Sold together as a bundle. A great start for junior developers and CSE students.",
  },
  {
    slug: "kindle-paperwhite-11-8gb",
    title: "Kindle Paperwhite 11th Gen (8GB) with Leather Cover",
    category: "books-education",
    condition: "like-new",
    price: 12500,
    location: "Gulshan, Dhaka",
    images: ["1519682337058-a94d519337bc", "1512820790803-83ca734da794"],
    views: 176,
    description:
      "6.8-inch adjustable warm light display, waterproof and registered-free. No ads, no scratches, battery lasts weeks. Comes with the official black leather cover and USB-C cable. Reset to factory settings before handover.",
  },

  // Sports & Outdoors
  {
    slug: "yoga-mat-8mm-tpe",
    title: "Yoga Mat 8mm TPE with Carry Strap — Teal",
    category: "sports-outdoors",
    condition: "new",
    price: 1900,
    location: "Dhanmondi, Dhaka",
    images: ["1571902943202-507ec2618e8f", "1534438327276-14e5300c3a48"],
    views: 87,
    description:
      "Brand new, unused 8mm TPE yoga mat — still in its original carry bag with strap. Non-slip texture on both sides, extra cushioning for knees and wrists. Ordered two by mistake, so selling one at cost. Pickup from Dhanmondi or delivery via courier.",
  },
  {
    slug: "spalding-nba-basketball",
    title: "Spalding NBA Indoor/Outdoor Basketball — Size 7",
    category: "sports-outdoors",
    condition: "used",
    price: 2600,
    location: "Mohammadpur, Dhaka",
    images: ["1546519638-68e109498ffc", "1579952363873-27f3bade9f55"],
    views: 79,
    description:
      "Official size 7 composite leather basketball. Played with on outdoor concrete for two months so the grip is worn but it still holds air perfectly. No cracks or peeling. Ideal for practice sessions and pickup games.",
  },
  {
    slug: "adjustable-dumbbell-set-20kg",
    title: "Adjustable Dumbbell Set 20kg (Pair, with Case)",
    category: "sports-outdoors",
    condition: "used",
    price: 6800,
    location: "Nasirabad, Chattogram",
    images: ["1517836357463-d25dfeac3438", "1534438327276-14e5300c3a48"],
    views: 113,
    description:
      "Pair of adjustable dumbbells with plates, spinlock collars and a plastic carry case. All plates and handles included as shown. Light paint chips on a few plates from use, mechanically perfect. Heavy item — pickup preferred.",
  },
  {
    slug: "adidas-predator-football",
    title: "Adidas Predator Training Football — Size 5",
    category: "sports-outdoors",
    condition: "like-new",
    price: 2800,
    location: "Zindabazar, Sylhet",
    images: ["1579952363873-27f3bade9f55", "1546519638-68e109498ffc"],
    views: 66,
    description:
      "Size 5 match ball used in two friendly games on grass. Holds air for weeks and the outer texture is still sharp. Great for training or weekend tournaments. Inflated and ready — pump not included.",
  },

  // Gaming
  {
    slug: "ps5-dualsense-controller",
    title: "PlayStation 5 DualSense Wireless Controller — White",
    category: "gaming",
    condition: "like-new",
    price: 9500,
    location: "Banani, Dhaka",
    images: ["1606144042614-b2417e99c4e3", "1493711662062-fa541adb3fc8"],
    views: 284,
    featured: true,
    description:
      "Genuine DualSense controller bought with my PS5 bundle and used for about 20 hours. No stick drift, haptic feedback and adaptive triggers work perfectly. Includes original box and USB-C cable.",
  },
  {
    slug: "logitech-g502-hero",
    title: "Logitech G502 Hero Gaming Mouse",
    category: "gaming",
    condition: "used",
    price: 3800,
    location: "Uttara, Dhaka",
    images: ["1550745165-9bc0b252726f", "1612287230202-1ff1d85d1bdf"],
    views: 157,
    description:
      "25K DPI HERO sensor with 11 programmable buttons and adjustable weights. Glides well on a large mousepad, no double-click issues. Slight shine on the left grip. Comes with the weight tuning box and braided cable.",
  },
  {
    slug: "steelseries-arctis-7-headset",
    title: "SteelSeries Arctis 7 Wireless Gaming Headset",
    category: "gaming",
    condition: "used",
    price: 11500,
    location: "Dhanmondi, Dhaka",
    images: ["1612287230202-1ff1d85d1bdf", "1606144042614-b2417e99c4e3"],
    views: 192,
    description:
      "Lossless 2.4GHz wireless headset with a retractable mic and ski-goggle suspension band. Battery lasts over 20 hours. Earcups are clean, fabric pads show light use. Includes the wireless transmitter and charging cable.",
  },
  {
    slug: "nintendo-switch-oled-white",
    title: "Nintendo Switch OLED — White Joy-Con, with Dock",
    category: "gaming",
    condition: "like-new",
    price: 34500,
    location: "Gulshan, Dhaka",
    images: ["1493711662062-fa541adb3fc8", "1550745165-9bc0b252726f"],
    views: 271,
    description:
      "Vibrant 7-inch OLED screen with no scratches or dead pixels. Both Joy-Cons work perfectly with no drift. Includes the white dock, HDMI cable and original charger. A screen protector has been fitted since day one.",
  },
];

const SOLD = {
  "jbl-flip-6": { order: 2, daysAgo: 52, rating: 4, comment: "Speaker arrived well packed and sounds exactly as described. Battery life is solid — happy with the purchase!" },
  "queen-bed-frame-walnut": { order: 4, daysAgo: 106, rating: 4, comment: "Sturdy bed and the storage lift works great. Delivery took a day longer than planned but the seller kept me updated." },
  "adidas-ultraboost-22-uk10": { order: 1, daysAgo: 14, rating: 5, comment: "Exactly as described — cleaned, genuine and super comfortable. The seller shipped the same day I paid." },
  "nintendo-switch-oled-white": { order: 3, daysAgo: 78, rating: 5, comment: "Flawless console, screen protector already on, and every accessory was in the box. My son is thrilled — thank you!" },
};

function toPriceMinor(value) {
  return Math.round(Number(value) * 100);
}

async function ensureListings({ users, categories }) {
  const now = Date.now();
  const results = new Map();
  let created = 0;

  for (let index = 0; index < LISTINGS.length; index += 1) {
    const item = LISTINGS[index];
    const seedKey = `seed:listing:${String(index + 1).padStart(2, "0")}`;
    const category = categories.get(item.category);
    const existing = await db.collection("listings").findOne({ seedKey });
    if (existing) {
      results.set(item.slug, existing);
      continue;
    }

    // Spread creation dates so "newest" sort and the 6-month charts look realistic.
    const createdAt = new Date(now - (index + 2) * 36 * 60 * 60 * 1000 - 30 * 60 * 1000);
    const priceMinor = toPriceMinor(item.price);
    const doc = {
      seedKey,
      title: item.title,
      description: item.description,
      images: item.images.map((id) => img(id)),
      priceMinor,
      currency: CURRENCY,
      categoryId: category._id,
      condition: item.condition,
      location: item.location,
      sellerId: String(users.seller._id),
      status: "approved",
      moderationNote: "",
      isFeatured: Boolean(item.featured),
      views: item.views,
      archivedAt: null,
      soldAt: null,
      soldTo: null,
      soldOrderId: null,
      reservation: null,
      createdAt,
      updatedAt: createdAt,
    };

    const inserted = await db.collection("listings").insertOne(doc);
    results.set(item.slug, { ...doc, _id: inserted.insertedId });
    created += 1;
  }

  return { listings: results, created };
}

/* --------------------------------- Orders -------------------------------- */

function buildOrderTimeline(base, { shippedAfterDays = 1, deliveredAfterDays = 3 } = {}) {
  const add = (days) => new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
  return {
    paidAt: new Date(base.getTime() + 5 * 60 * 1000),
    shippedAt: add(shippedAfterDays),
    deliveredAt: add(deliveredAfterDays),
  };
}

async function ensureOrdersAndReviews({ users, listings }) {
  const buyer = users.buyer;
  const seller = users.seller;
  const now = Date.now();
  const summary = { ordersCreated: 0, reviewsCreated: 0, soldMarked: 0 };

  for (const [slug, config] of Object.entries(SOLD)) {
    const listing = listings.get(slug);
    if (!listing) continue;
    const seedKey = `seed:order:${config.order}`;
    let order = await db.collection("orders").findOne({ seedKey });
    const base = new Date(now - config.daysAgo * 24 * 60 * 60 * 1000 - 2 * 60 * 60 * 1000);
    const times = buildOrderTimeline(base);
    const currency = listing.currency || CURRENCY;
    const amountMinor = listing.priceMinor;

    if (!order) {
      order = {
        _id: new ObjectId(),
        seedKey,
        orderNumber: `BC-SEED${String(config.order).padStart(4, "0")}`,
        buyerId: String(buyer._id),
        sellerId: String(seller._id),
        listingId: listing._id,
        listingSnapshot: {
          listingId: listing._id,
          title: listing.title,
          image: listing.images[0] || null,
          priceMinor: amountMinor,
          currency,
          condition: listing.condition || null,
        },
        amountMinor,
        currency,
        status: "delivered",
        paymentStatus: "paid",
        shippingAddress: {
          fullName: buyer.name,
          phone: buyer.phone || "+8801711000001",
          address: "House 14, Road 7, Dhanmondi",
          city: "Dhaka",
          area: "Dhanmondi",
          postalCode: "1209",
          notes: "",
        },
        checkoutAttempts: 1,
        timeline: [
          { status: "pending", at: base, by: "buyer" },
          { status: "confirmed", at: times.paidAt, by: "system", note: "Payment confirmed via Stripe Checkout" },
          { status: "shipped", at: times.shippedAt, by: "seller" },
          { status: "delivered", at: times.deliveredAt, by: "buyer" },
        ],
        paidAt: times.paidAt,
        shippedAt: times.shippedAt,
        deliveredAt: times.deliveredAt,
        cancelledAt: null,
        refundedAt: null,
        refundReason: "",
        createdAt: base,
        updatedAt: times.deliveredAt,
      };
      await db.collection("orders").insertOne(order);
      summary.ordersCreated += 1;
    }

    // Payment record for the order (idempotent by seedKey).
    const paymentSeedKey = `${seedKey}:payment`;
    const existingPayment = await db.collection("payments").findOne({ seedKey: paymentSeedKey });
    if (!existingPayment) {
      const transactionId = `txn_seed_${String(config.order).padStart(4, "0")}`;
      await db.collection("payments").insertOne({
        seedKey: paymentSeedKey,
        orderId: order._id,
        buyerId: String(buyer._id),
        sellerId: String(seller._id),
        amountMinor,
        currency,
        method: "stripe_checkout",
        status: "paid",
        attempt: 1,
        transactionId,
        checkoutSessionId: `cs_test_seed${String(config.order).padStart(18, "0")}`,
        gatewayResponse: {
          sessionStatus: "complete",
          paymentStatus: "paid",
          amountTotal: amountMinor,
          currency: currency.toLowerCase(),
        },
        createdAt: order.createdAt,
        updatedAt: order.paidAt,
        paidAt: order.paidAt,
        refundedAt: null,
      });
    }

    // Mark the listing as sold (only once; never touches real (non-seed) listings).
    if (listing.status !== "sold") {
      await db.collection("listings").updateOne(
        { _id: listing._id, seedKey: listing.seedKey, status: { $ne: "sold" } },
        {
          $set: {
            status: "sold",
            soldAt: order.paidAt,
            soldTo: String(buyer._id),
            soldOrderId: order._id,
            isFeatured: false,
            updatedAt: order.paidAt,
          },
        },
      );
      summary.soldMarked += 1;
      // Keep the in-memory copy in sync for any later lookups.
      await db.collection("listings").updateOne({ _id: listing._id }, { $set: { status: "sold" } });
    } else {
      await db.collection("listings").updateOne(
        { _id: listing._id, seedKey: listing.seedKey },
        { $set: { soldAt: order.paidAt, soldTo: String(buyer._id), soldOrderId: order._id, isFeatured: false } },
      );
    }

    // Review for each delivered order (unique per order).
    const reviewSeedKey = `${seedKey}:review`;
    const existingReview = await db.collection("reviews").findOne({ seedKey: reviewSeedKey });
    if (!existingReview) {
      const reviewAt = new Date(order.deliveredAt.getTime() + 20 * 60 * 60 * 1000);
      await db.collection("reviews").insertOne({
        seedKey: reviewSeedKey,
        orderId: order._id,
        reviewerId: String(buyer._id),
        sellerId: String(seller._id),
        listingId: listing._id,
        rating: config.rating,
        comment: config.comment,
        createdAt: reviewAt > new Date() ? new Date() : reviewAt,
      });
      summary.reviewsCreated += 1;
    }
  }

  return summary;
}

/* --------------------- Wishlist & in-app notifications ------------------- */

async function ensureWishlistAndNotifications({ users, listings }) {
  // Use listings that remain available after the seed (not in the SOLD map).
  const available = [...listings.entries()].filter(([slug]) => !(slug in SOLD)).slice(0, 3).map(([, l]) => String(l._id));
  if (available.length > 0) {
    await db.collection("users").updateOne(
      { _id: users.buyer._id },
      { $addToSet: { wishlist: { $each: available } } },
    );
  }

  const firstOrder = await db.collection("orders").findOne({ seedKey: "seed:order:1" });
  const firstListing = listings.get("adidas-ultraboost-22-uk10");
  const notifications = [
    {
      recipientId: String(users.buyer._id),
      type: "order_delivered",
      title: "Order delivered",
      message: `Your order ${firstOrder?.orderNumber || "BC-SEED0001"} was marked as delivered. Don't forget to leave a review!`,
      link: firstOrder ? `/dashboard/user/orders/${firstOrder._id}` : "/dashboard/user/orders",
      relatedIds: { seedKey: "seed:notif:buyer:delivered", orderId: String(firstOrder?._id || "") },
    },
    {
      recipientId: String(users.buyer._id),
      type: "welcome",
      title: "Welcome to Bechedaw",
      message: "Browse verified listings, save favourites to your wishlist, or apply to become a seller.",
      link: "/listings",
      relatedIds: { seedKey: "seed:notif:buyer:welcome" },
    },
    {
      recipientId: String(users.seller._id),
      type: "review_received",
      title: "New review received",
      message: `A buyer rated "${firstListing?.title || "your listing"}" 5/5.`,
      link: firstListing ? `/listings/${firstListing._id}` : "/dashboard/seller/sales",
      relatedIds: { seedKey: "seed:notif:seller:review", listingId: String(firstListing?._id || "") },
    },
    {
      recipientId: String(users.seller._id),
      type: "order_delivered",
      title: "Order delivered",
      message: `Buyer confirmed delivery for order ${firstOrder?.orderNumber || "BC-SEED0001"}.`,
      link: firstOrder ? `/dashboard/seller/sales/${firstOrder._id}` : "/dashboard/seller/sales",
      relatedIds: { seedKey: "seed:notif:seller:delivered", orderId: String(firstOrder?._id || "") },
    },
    {
      recipientId: String(users.admin._id),
      type: "seller_application_received",
      title: "New seller application",
      message: "Mitu's Book Nook submitted a seller application and is waiting for review.",
      link: "/dashboard/admin/sellers",
      relatedIds: { seedKey: "seed:notif:admin:application" },
    },
  ];

  let created = 0;
  for (const item of notifications) {
    const exists = await db.collection("notifications").findOne({ "relatedIds.seedKey": item.relatedIds.seedKey });
    if (exists) continue;
    await db.collection("notifications").insertOne({ ...item, readAt: null, createdAt: new Date() });
    created += 1;
  }
  return created;
}

/* ---------------------------------- Main --------------------------------- */

async function main() {
  validateEnvironment();
  console.log(`[seed] Connecting to MongoDB (database: ${DB_NAME})…`);
  db = await connectToDatabase();
  await ensureDatabaseIndexes();

  console.log(`[seed] Provisioning accounts through Better Auth at ${AUTH_URL} …`);
  const { users, credentials } = await ensureAccounts();

  console.log("[seed] Provisioning categories, listings, orders, reviews…");
  const categories = await ensureCategories();
  const { listings, created: listingsCreated } = await ensureListings({ users, categories });
  const orderSummary = await ensureOrdersAndReviews({ users, listings });
  const notificationsCreated = await ensureWishlistAndNotifications({ users, listings });

  const [totalListings, approvedListings, soldListings, totalOrders, totalReviews, pendingApps] = await Promise.all([
    db.collection("listings").countDocuments({ seedKey: { $exists: true } }),
    db.collection("listings").countDocuments({ seedKey: { $exists: true }, status: "approved", archivedAt: null }),
    db.collection("listings").countDocuments({ seedKey: { $exists: true }, status: "sold" }),
    db.collection("orders").countDocuments({ seedKey: { $exists: true } }),
    db.collection("reviews").countDocuments({ seedKey: { $exists: true } }),
    db.collection("sellerApplications").countDocuments({ status: "pending" }),
  ]);

  console.log("\n[seed] Done.");
  console.log(`  Categories:        ${categories.size}`);
  console.log(`  Seed listings:     ${totalListings} (${approvedListings} approved & available, ${soldListings} sold via seed orders)${listingsCreated ? ` — ${listingsCreated} created this run` : ""}`);
  console.log(`  Seed orders:       ${totalOrders} delivered (${orderSummary.ordersCreated} created this run)`);
  console.log(`  Seed reviews:      ${totalReviews} (${orderSummary.reviewsCreated} created this run)`);
  console.log(`  Notifications:     ${notificationsCreated} created this run`);
  console.log(`  Pending applications in DB: ${pendingApps}`);
  console.log("\n  Development sign-in accounts (Better Auth):");
  for (const c of credentials) {
    console.log(`   - ${c.label.padEnd(15)} ${c.email}  (password source: ${c.passwordSource})`);
  }
  if (Object.values(credentials).some((c) => c.passwordSource === "api/.seed-credentials.json")) {
    console.log("  Generated local passwords are in api/.seed-credentials.json (git-ignored); they are not printed.");
  }
  console.log("\n  These accounts are for local development only. Never reuse them in production.");
  console.log("  Start the API (cd api && npm run dev) and web app (cd web && npm run dev), then sign in at /login.\n");
}

try {
  await main();
} catch (error) {
  if (error instanceof SeedError) {
    console.error(`\n[seed] ${error.message}`);
  } else {
    console.error("[seed] Failed:", error?.message || error);
  }
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
