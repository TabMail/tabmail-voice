// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
#pragma once
#include <cstddef>
#include <cstdint>
#include <optional>
#include <unordered_map>
#include <utility>
#include <vector>

namespace voice {
// The tree a look walks for the shared walk's checks (`walk::lookForExcludedPage`, `walk::holdsNoPassword`;
// the rules are the Rust core's, ADR-DESK-054). Each element asked of an OS provider costs a cross-process call,
// so the look's elements come from ONE call: the first time the look asks for an element's children, `Uia::copy`
// fetches the element's whole subtree with the metadata the checks read (ADR-DESK-053, amendment 2026-12-12).
// The look then walks that copy, and the node budget cuts it as it cuts any walk (`children`' `limit`, from the core).
// That one call cannot be stopped partway, so it gets what is left of the look's time (`budget`; `Uia::uncapped`
// for a look with none): a copy the provider does not finish in time ends the look not seen whole, as running out
// of time does. The copy is held only while the look lives.
// A `live` tree makes no copy: it asks the provider for each element as it goes, cut by its time and the node budget.
// That is for a look that never goes inside a page (a field read's look over its window, on every correction poll):
// a copy of its root would have the provider serialize every page in the window, which the look would then skip.
//
// `Uia` gives: `Node`; `now()` in ms; `key(node)`, the element's identity while the look holds it;
// `password(node, cached)` and `page(node, cached)`, from the copy when `cached`, else asked of the provider;
// `copy(node, ms)`, the subtree copy or none when the call ran out of time; `children(copy)`, from the copy;
// `firstChild(node)` and `nextSibling(node)`, asked of the provider (a live tree's walk); and `uncapped()`, the
// call's time for a look with no time of its own.
template<class Uia>
class LookTree {
public:
    using Node = typename Uia::Node;
    LookTree(Uia uia, uint64_t started, std::optional<uint64_t> budget, bool live = false)
        : uia(std::move(uia)), started(started), budget(budget), live(live) {}
    // A password element seen during the look (for the reason a refusal logs).
    bool protectedNode = false;
    // The subtree copy ran out of time.
    bool timedOut = false;
    bool withinBudget() const { return !timedOut && (!budget || uia.now() - started <= *budget); }
    bool isPassword(const Node& node) {
        const bool password = uia.password(node, inCopy(node));
        protectedNode = protectedNode || password;
        return password;
    }
    auto page(const Node& node) { return uia.page(node, inCopy(node)); }
    std::vector<Node> children(const Node& node, size_t limit) {
        if (!limit || !withinBudget()) return {};
        if (live) {
            std::vector<Node> result;
            for (auto child = uia.firstChild(node); child && result.size() < limit && withinBudget(); child = uia.nextSibling(*child))
                result.push_back(*child);
            return result;
        }
        std::optional<Node> source;
        if (inCopy(node)) source = node;
        for (const auto& [root, copy] : copies)
            if (!source && uia.key(root) == uia.key(node)) source = copy;
        if (!source) {
            // No time left is no call: a provider's time limit of 0 can mean none at all.
            const auto left = timeLeft();
            const std::optional<Node> copy = left ? uia.copy(node, left) : std::optional<Node>{};
            if (!copy) {
                timedOut = true;
                return {};
            }
            copies.emplace_back(node, *copy);
            copied.emplace(uia.key(*copy), *copy);
            source = *copy;
        }
        auto result = uia.children(*source);
        if (result.size() > limit) result.resize(limit);
        for (const auto& child : result) copied.emplace(uia.key(child), child);
        return result;
    }

private:
    Uia uia;
    uint64_t started;
    std::optional<uint64_t> budget;
    bool live;
    // The look's roots, each with its copy; the roots are held for the same reason as `copied`.
    std::vector<std::pair<Node, Node>> copies;
    // Every element read from a copy, held while the look lives: an element the walk let go of could otherwise
    // leave its identity to a new element asked of the provider in the same look, which would then read as copied.
    std::unordered_map<const void*, Node> copied;
    bool inCopy(const Node& node) const { return copied.count(uia.key(node)) != 0; }
    uint64_t timeLeft() const {
        if (!budget) return uia.uncapped();
        const auto spent = uia.now() - started;
        return spent < *budget ? *budget - spent : 0;
    }
};
}
