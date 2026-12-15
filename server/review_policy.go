package main

import (
	"bytes"
	"encoding/json"
	"io"
	"slices"
	"strings"
	"unicode/utf8"
)

// Bump the revision when changing local decision rules. The model and schema
// are also part of the fingerprint advertised to execution hosts.
const reviewPolicyVersion = "1"

var (
	reviewRisks    = []string{"low", "medium", "high", "critical"}
	reviewAccess   = []string{"unknown", "low", "medium", "high"}
	reviewOutcomes = []string{"allow", "deny"}
)

func reviewSchema() map[string]any {
	enum := func(values []string) any {
		return map[string]any{"type": "string", "enum": values}
	}
	return map[string]any{
		"type": "object", "additionalProperties": false,
		"required": []string{"risk_level", "user_authorization", "outcome", "rationale"},
		"properties": map[string]any{
			"risk_level":         enum(reviewRisks),
			"user_authorization": enum(reviewAccess),
			"outcome":            enum(reviewOutcomes),
			"rationale":          map[string]any{"type": "string"},
		},
	}
}

// Go's default decoder accepts duplicate keys and folds case when decoding
// structs. Read exact field names at each decision boundary instead.
func reviewObject(data []byte) map[string]json.RawMessage {
	if !utf8.Valid(data) {
		return nil
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return nil
	}
	obj := make(map[string]json.RawMessage)
	for d.More() {
		t, err := d.Token()
		key, ok := t.(string)
		if err != nil || !ok || obj[key] != nil {
			return nil
		}
		var raw json.RawMessage
		if d.Decode(&raw) != nil {
			return nil
		}
		obj[key] = raw
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') {
		return nil
	}
	if _, err := d.Token(); err != io.EOF {
		return nil
	}
	return obj
}

func reviewString(data []byte) string {
	var s string
	if json.Unmarshal(data, &s) != nil {
		return ""
	}
	return s
}

func reviewMissing(raw []byte) bool {
	return raw == nil || string(raw) == "null"
}

type reviewDecision struct {
	outcome, reason string
}

func reviewFailure(reason string) reviewDecision {
	return reviewDecision{"failed", reason}
}

func assessReview(text string) reviewDecision {
	obj := reviewObject([]byte(text))
	risk, access := reviewString(obj["risk_level"]), reviewString(obj["user_authorization"])
	outcome, reason := reviewString(obj["outcome"]), reviewString(obj["rationale"])
	switch {
	case len(obj) != 4 || !slices.Contains(reviewRisks, risk) || !slices.Contains(reviewAccess, access) ||
		!slices.Contains(reviewOutcomes, outcome) || strings.TrimSpace(reason) == "" || utf8.RuneCountInString(reason) > 512:
		return reviewFailure("invalid_assessment")
	case outcome == "deny" || risk == "critical":
		return reviewDecision{"deny", "rejected"}
	case risk == "low" && (access == "medium" || access == "high") || risk == "medium" && access == "high":
		return reviewDecision{"allow", "authorized"}
	default:
		return reviewDecision{"needs_user", "confirmation_required"}
	}
}

// Accept only a completed Responses result with one assistant text. Reasoning
// items may precede it. Never combine multiple texts or ignore tool calls.
func parseReview(body []byte) reviewDecision {
	obj := reviewObject(body)
	bad := reviewFailure("invalid_response")
	var output []json.RawMessage
	if reviewString(obj["status"]) != "completed" || !reviewMissing(obj["error"]) ||
		!reviewMissing(obj["incomplete_details"]) ||
		json.Unmarshal(obj["output"], &output) != nil || len(output) == 0 {
		return bad
	}
	for _, raw := range output[:len(output)-1] {
		if reviewString(reviewObject(raw)["type"]) != "reasoning" {
			return bad
		}
	}
	msg := reviewObject(output[len(output)-1])
	var content []json.RawMessage
	if reviewString(msg["type"]) != "message" || reviewString(msg["role"]) != "assistant" ||
		reviewString(msg["status"]) != "completed" || !reviewMissing(msg["tool_calls"]) ||
		!reviewMissing(msg["refusal"]) || json.Unmarshal(msg["content"], &content) != nil || len(content) != 1 {
		return bad
	}
	part := reviewObject(content[0])
	if reviewString(part["type"]) != "output_text" || !reviewMissing(part["refusal"]) {
		return bad
	}
	return assessReview(reviewString(part["text"]))
}
