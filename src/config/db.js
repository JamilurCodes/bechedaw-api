import { MongoClient } from "mongodb";

let client;
let database;
let connecting;

/**
 * Connect once and reuse the client for the lifetime of the process.
 * Concurrent callers share the same in-flight connection attempt.
 */
export async function connectToDatabase() {
  if (database) return database;
  if (connecting) return connecting;

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is required");

  const dbName = (
    process.env.MONGODB_DB_NAME ||
    process.env.DB_NAME ||
    ""
  ).trim();

  const mongoClient = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 20,
  });

  connecting = (async () => {
    try {
      await mongoClient.connect();
      client = mongoClient;
      database = dbName ? client.db(dbName) : client.db();
      console.log(`Connected to MongoDB${dbName ? `: ${dbName}` : ""}`);
      return database;
    } catch (error) {
      await mongoClient.close().catch(() => {});
      throw error;
    } finally {
      connecting = undefined;
    }
  })();

  return connecting;
}

export function getDatabase() {
  if (!database) throw new Error("MongoDB has not been connected");
  return database;
}

export function getDatabaseOrNull() {
  return database || null;
}

export async function pingDatabase() {
  if (!database) return false;
  try {
    await database.command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export async function closeDatabase() {
  if (client) {
    await client.close().catch(() => {});
    client = undefined;
    database = undefined;
    connecting = undefined;
  }
}
