
const { MongoClient } = require('mongodb');

async function checkDB() {
    const uri = process.env.MONGODB_URI;
    console.log('Using URI (truncated):', uri ? uri.substring(0, 20) + '...' : 'NONE');

    if (!uri) {
        console.error('MONGODB_URI is not set');
        return;
    }

    const client = new MongoClient(uri);

    try {
        await client.connect();
        console.log('Connected to MongoDB');
        const db = client.db('learnitabDatabase');

        const collections = await db.listCollections().toArray();
        console.log('Collections in learnitabDatabase:', collections.map(c => c.name));

        for (const coll of collections) {
            const count = await db.collection(coll.name).countDocuments();
            console.log(` - ${coll.name}: ${count} documents`);
        }

        // Check other databases just in case
        const admin = client.db().admin();
        const dbs = await admin.listDatabases();
        console.log('All Databases:', dbs.databases.map(d => d.name));

    } catch (err) {
        console.error('DB Error:', err.message);
    } finally {
        await client.close();
    }
}

checkDB();
