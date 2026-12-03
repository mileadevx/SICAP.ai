import { callAPI } from "@/utils/api";
import { env } from "./env";

const emailTemplates = {
  welcome: 8,
  limitContact: 11,
} as const;

const listmonkLists = {
  users: 6,
} as const;

interface ListmonkSubscriber {
  id: number;
  created_at: string;
  updated_at: string;
  uuid: string;
  email: string;
  name: string;
  attribs: Record<string, unknown>;
  status: string;
  lists: { id: string }[];
}

function listmonkRequest({
  method = "POST",
  endpoint,
  data = undefined,
}: {
  method?: "POST" | "PUT" | "PATCH" | "DELETE" | "GET";
  endpoint: string;
  data?: Record<string, unknown>;
}) {
  return callAPI({
    method,
    url: `${env.LISTMONK_API_URL}${endpoint}`,
    body: data,
    headers: {
      Authorization: `token ${env.LISTMONK_API_KEY}`,
    },
  });
}

export async function addSubscriber({
  email,
  name,
  attribs,
}: {
  email: string;
  name: string;
  attribs: Record<string, unknown>;
}) {
  return await listmonkRequest({
    endpoint: "/subscribers",
    data: {
      email,
      name,
      status: "enabled",
      lists: [listmonkLists.users],
      attribs,
    },
  });
}

export async function messageSubscriber({
  email,
  template,
  data,
}: {
  email: string;
  template: keyof typeof emailTemplates;
  data?: Record<string, unknown>;
}) {
  return await listmonkRequest({
    endpoint: "/tx",
    data: {
      subscriber_email: email,
      template_id: emailTemplates[template],
      from_email: env.LISTMONK_FROM_EMAIL,
      data,
    },
  });
}

export async function getSubscriberInfo(email: string) {
  const res = (await listmonkRequest({
    method: "GET",
    endpoint: `/subscribers?query=subscribers.email='${email}'`,
  })) as { data: { results: ListmonkSubscriber[] } };

  const [subscriber] = res.data.results || [];
  return subscriber;
}

export async function addSubscriberToLists({
  email,
  lists,
}: {
  email: string;
  lists: (keyof typeof listmonkLists)[];
}) {
  const subscriber = await getSubscriberInfo(email);

  if (!subscriber) {
    return;
  }

  return await listmonkRequest({
    method: "PUT",
    endpoint: "/subscribers/lists",
    data: {
      ids: [subscriber.id],
      action: "add",
      target_list_ids: lists.map((list) => listmonkLists[list]),
      status: "confirmed",
    },
  });
}

/**
 * Mails a message from the limit screen's contact form to `to` through the transactional API,
 * with the sender as reply-to. `to` must be a subscriber in Listmonk. Returns whether Listmonk
 * accepted the message: it answers `{ data: true }` on success and `{ message }` on an error.
 */
export async function sendLimitContact({
  to,
  replyTo,
  data,
}: {
  to: string;
  replyTo?: string;
  data: Record<string, unknown>;
}): Promise<boolean> {
  const res = (await listmonkRequest({
    endpoint: "/tx",
    data: {
      subscriber_email: to,
      template_id: emailTemplates.limitContact,
      from_email: env.LISTMONK_FROM_EMAIL,
      headers: replyTo ? [{ "Reply-To": replyTo }] : undefined,
      data,
    },
  })) as { data?: unknown } | null;
  return res?.data === true;
}
