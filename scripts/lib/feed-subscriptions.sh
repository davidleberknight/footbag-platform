#!/usr/bin/env bash
# shellcheck shell=bash
# scripts/lib/feed-subscriptions.sh
#
# Whether a notification feed's queue is a confirmed subscriber of its topic,
# read from the account.
#
# A feed is a topic, a queue subscribed to it, and a worker polling the queue.
# The queue existing proves nothing about the feed: a queue whose subscription
# is missing or still pending confirmation collects nothing, and the worker
# polls an empty queue forever without complaint. So the question asked here
# is the one that decides whether notifications arrive: does the topic list
# this queue as a confirmed sqs subscriber. A pending subscription answers no.
#
# It refuses to call a failed read an answer. Only a listing that came back
# decides yes or no; any other failure is "unread", carrying the tool's own
# message, and the caller decides what an unread subscription means for its
# run. A queue URL that is empty answers no, because there is no queue to be
# subscribed.
#
# Sourced, never run. It records nothing in a closing report itself, so a
# caller on the closing-report library and one that is not can both use it.

# Test seam (CI only; operators never set this): replaces the aws binary for
# every read made here. Said on stderr when in use, because a stubbed read
# proves nothing about the account.
FEED_SUBS_AWS_BIN="${FEED_SUBS_AWS_BIN:-aws}"
if [[ "$FEED_SUBS_AWS_BIN" != "aws" ]]; then
  echo "SYNTHETIC: FEED_SUBS_AWS_BIN='${FEED_SUBS_AWS_BIN}' -- this read proves nothing about the account." >&2
fi

# feed_queue_subscribed <topic-arn> <queue-url> <region> [aws-arg...]
#
# Sets FEED_SUB to yes, no or unread, and FEED_SUB_WHY to the tool's last line
# when the listing failed (empty otherwise). An empty <region> leaves the
# region to the caller's profile. Any further arguments, such as --profile, go
# to the aws call unchanged.
#
# The topic lists its subscribers by the queue's ARN, not its URL, so the URL
# Terraform publishes is turned into the ARN it names: the region, the account
# and the queue name are the URL's three parts.
feed_queue_subscribed() {
  local topic="$1" url="$2" region="$3"
  shift 3
  local queue_arn out
  local region_args=()
  FEED_SUB="no"
  FEED_SUB_WHY=""
  if [[ ! "$url" =~ ^https://sqs\.([a-z0-9-]+)\.amazonaws\.com/([0-9]{12})/([A-Za-z0-9_-]+)$ ]]; then
    return 0
  fi
  queue_arn="arn:aws:sqs:${BASH_REMATCH[1]}:${BASH_REMATCH[2]}:${BASH_REMATCH[3]}"
  [[ -n "$region" ]] && region_args=(--region "$region")
  if ! out="$("$FEED_SUBS_AWS_BIN" sns list-subscriptions-by-topic --topic-arn "$topic" \
        --query "Subscriptions[?Protocol=='sqs' && Endpoint=='${queue_arn}'].SubscriptionArn" \
        --output text "${region_args[@]}" "$@" 2>&1)"; then
    FEED_SUB="unread"
    FEED_SUB_WHY="$(tail -n 1 <<<"$out")"
    [[ -n "$FEED_SUB_WHY" ]] || FEED_SUB_WHY="the subscription listing failed and said nothing"
    return 0
  fi
  # A confirmed subscription is listed by its ARN; a pending one by the word
  # PendingConfirmation, which collects nothing yet.
  if grep -q '^arn:aws:sns:' <<<"$out"; then
    FEED_SUB="yes"
  fi
  return 0
}
