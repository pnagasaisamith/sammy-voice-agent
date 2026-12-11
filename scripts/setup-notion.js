import fetch from 'node-fetch';
import dotenv from 'dotenv';

dotenv.config();

const token = process.env.NOTION_TOKEN;
const headers = {
  'Authorization': `Bearer ${token}`,
  'Notion-Version': '2022-06-28',
  'Content-Type': 'application/json',
};

async function createPageAsParent() {
  console.log('🔄 Creating parent page...');

  try {
    const res = await fetch('https://api.notion.com/v1/pages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        parent: { type: 'workspace', workspace: true },
        properties: {
          'title': {
            title: [{ text: { content: 'Sammy Schedules' } }],
          },
        },
      }),
    });

    if (!res.ok) {
      const err = await res.json();
      console.error('❌ Failed to create parent page:', err.message || JSON.stringify(err));
      return null;
    }

    const page = await res.json();
    console.log(`✅ Parent page created: ${page.id}`);
    return page.id;
  } catch (e) {
    console.error('❌ Error:', e.message);
    return null;
  }
}

async function createDatabase(parentId) {
  console.log('\n🔄 Creating Daily Schedule database...');

  try {
    const res = await fetch('https://api.notion.com/v1/databases', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        parent: { type: 'page_id', page_id: parentId },
        title: [{ text: { content: 'Daily Schedule' } }],
        properties: {
          'Date': {
            type: 'date',
            date: {},
          },
          'Day Work': {
            type: 'rich_text',
            rich_text: {},
          },
          'Name': {
            type: 'title',
            title: {},
          },
        },
      }),
    });

    if (!res.ok) {
      const err = await res.json();
      console.error('❌ Failed:', err.message || JSON.stringify(err));
      return null;
    }

    const db = await res.json();
    console.log(`✅ Database created!`);
    console.log(`📌 Database ID: ${db.id}`);
    return db.id;
  } catch (e) {
    console.error('❌ Error:', e.message);
    return null;
  }
}

async function addSampleEntry(dbId) {
  if (!dbId) return;

  console.log('\n🔄 Adding sample schedule entry...');

  try {
    const today = new Date().toISOString().split('T')[0];
    const res = await fetch('https://api.notion.com/v1/pages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        parent: { database_id: dbId },
        properties: {
          'Name': {
            title: [{ text: { content: 'Sample Day' } }],
          },
          'Date': {
            date: { start: today },
          },
          'Day Work': {
            rich_text: [
              { text: { content: '5:00am - 7:00am - wake up\n7:00am - 9:00am - breakfast & code\n10:00am - 1:00pm - sammy time\n1:00pm - 3:00pm - lunch & meetings' } },
            ],
          },
        },
      }),
    });

    if (!res.ok) {
      const err = await res.json();
      console.error('❌ Failed:', err.message || JSON.stringify(err));
      return;
    }

    console.log('✅ Sample entry added!');
  } catch (e) {
    console.error('❌ Error:', e.message);
  }
}

async function main() {
  console.log('🚀 Setting up Notion for Sammy...\n');
  const parentId = await createPageAsParent();
  if (!parentId) {
    console.error('❌ Failed to create parent page. Aborting.');
    return;
  }

  const dbId = await createDatabase(parentId);

  if (dbId) {
    await addSampleEntry(dbId);
    console.log(`\n📝 Update your .env with this line:`);
    console.log(`NOTION_SCHEDULE_DB_ID=${dbId}`);
  }
}

main();
