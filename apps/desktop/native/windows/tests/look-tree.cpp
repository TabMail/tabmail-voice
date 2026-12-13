// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
// LookTree (src/look_tree.h) with a fake provider, through the shared walk's own checks
// (`walk::holdsNoPassword`, `walk::lookForExcludedPage`, the Rust core's rules): a look's elements come from one
// copy call, bounded by what is left of the look's time; a copy that runs out of time, and a copy larger than the
// node budget, are never seen whole. A live tree makes no copy and asks the provider for each element.
#include "../src/look_tree.h"
#include "../../shared/context/walk.h"
#include <algorithm>
#include <deque>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>

using namespace voice;
struct Element {
    bool password = false;
    std::optional<bool> excludedPage;
    std::vector<Element*> children;
    Element* parent = nullptr;
};
// Gives each element its parent, for a live tree's walk to its next sibling.
static void adopt(Element& node) { for (auto* child : node.children) { child->parent = &node; adopt(*child); } }
// What the provider was asked.
struct Calls {
    uint64_t clock = 0;
    std::vector<uint64_t> copies;          // each copy call's time limit
    bool copyTimesOut = false;
    size_t uncachedReads = 0, cachedReads = 0;
    size_t liveSteps = 0;                  // a live tree's calls for a first child or a next sibling
    std::deque<Element> copied;            // each copy's root: an element of its own, as UI Automation's is
};
struct Fake {
    using Node = Element*;
    std::shared_ptr<Calls> calls;
    uint64_t now() const { return calls->clock; }
    static const void* key(Node node) { return node; }
    static uint64_t uncapped() { return 5000; }
    bool password(Node node, bool cached) const { ++(cached ? calls->cachedReads : calls->uncachedReads); return node->password; }
    std::optional<bool> page(Node node, bool cached) const { ++(cached ? calls->cachedReads : calls->uncachedReads); return node->excludedPage; }
    std::optional<Node> copy(Node node, uint64_t ms) const {
        calls->copies.push_back(ms);
        if (calls->copyTimesOut) return std::nullopt;
        return &calls->copied.emplace_back(*node);
    }
    static std::vector<Node> children(Node node) { return node->children; }
    std::optional<Node> firstChild(Node node) const {
        ++calls->liveSteps;
        return node->children.empty() ? std::nullopt : std::optional<Node>(node->children.front());
    }
    std::optional<Node> nextSibling(Node node) const {
        ++calls->liveSteps;
        const auto& siblings = node->parent->children;
        auto next = std::find(siblings.begin(), siblings.end(), node);
        return ++next == siblings.end() ? std::nullopt : std::optional<Node>(*next);
    }
};
struct Exclusions { bool excludes(bool excluded) const { return excluded; } };
static void expect(bool ok, const std::string& name) { if (!ok) throw std::runtime_error(name); }

int main() {
    try {
        // A field: a paragraph holding two runs, and a line.
        Element runA{}, runB{}, paragraph{false, {}, {&runA, &runB}}, line{}, field{false, {}, {&paragraph, &line}};
        adopt(field);
        {
            auto calls = std::make_shared<Calls>();
            LookTree<Fake> tree(Fake{calls}, 0, std::nullopt);
            expect(walk::holdsNoPassword(tree, &field), "a field with no password element holds none");
            expect(calls->copies.size() == 1, "the look's elements come from one copy call");
            expect(calls->copies[0] == Fake::uncapped(), "a look with no time of its own gives the copy the uncapped time");
            expect(calls->uncachedReads == 1 && calls->cachedReads == 4, "only the root is asked of the provider; the rest is read from the copy");
            const auto rootReads = calls->uncachedReads;
            expect(walk::lookForExcludedPage(tree, &field, Exclusions{}, true) == walk::PageLook::none && calls->copies.size() == 1,
                "a second look at the same root in one tree reads the same copy, with no second call");
            expect(calls->uncachedReads > rootReads && calls->cachedReads > 4,
                "the second look asks the provider for the root only, and reads the rest from the copy");
        }
        {
            runB.password = true;
            auto calls = std::make_shared<Calls>();
            LookTree<Fake> tree(Fake{calls}, 0, std::nullopt);
            expect(!walk::holdsNoPassword(tree, &field) && tree.protectedNode, "a password element in the copy refuses the field");
            runB.password = false;
        }
        {
            paragraph.excludedPage = true;
            auto calls = std::make_shared<Calls>();
            LookTree<Fake> tree(Fake{calls}, 0, std::nullopt);
            expect(walk::lookForExcludedPage(tree, &field, Exclusions{}, true) == walk::PageLook::excluded, "an excluded page in the copy is found");
            paragraph.excludedPage.reset();
        }
        {
            // The copy gets what is left of the look's time.
            auto calls = std::make_shared<Calls>();
            calls->clock = 130;
            LookTree<Fake> tree(Fake{calls}, 100, 200);
            expect(walk::holdsNoPassword(tree, &field), "a look within its time reads its copy");
            expect(calls->copies.size() == 1 && calls->copies[0] == 170, "the copy's time limit is what is left of the look's time");
        }
        {
            // A copy that runs out of time: the look is not seen whole, and a field is never read.
            auto calls = std::make_shared<Calls>();
            calls->copyTimesOut = true;
            LookTree<Fake> tree(Fake{calls}, 0, 1000);
            expect(walk::lookForExcludedPage(tree, &field, Exclusions{}, true) == walk::PageLook::notSeenWhole,
                "a copy that runs out of time leaves the look not seen whole");
            expect(tree.timedOut && !tree.withinBudget(), "a copy that ran out of time ends the look's time");
            auto again = std::make_shared<Calls>();
            again->copyTimesOut = true;
            LookTree<Fake> census(Fake{again}, 0, std::nullopt);
            expect(!walk::holdsNoPassword(census, &field), "a census whose copy runs out of time refuses the field, even with no time limit of its own");
        }
        {
            // No time left: no copy call at all (a provider's limit of 0 can mean none), and the look is not seen whole.
            auto calls = std::make_shared<Calls>();
            calls->clock = 300;
            LookTree<Fake> tree(Fake{calls}, 100, 200);
            expect(walk::lookForExcludedPage(tree, &field, Exclusions{}, true) == walk::PageLook::notSeenWhole && calls->copies.empty(),
                "with no time left, no copy is asked for and the look is not seen whole");
        }
        {
            // The node budget cuts the copy's walk as it cut the walk through the provider.
            const auto budget = walk::limits().nodeBudget;
            std::vector<Element> many(budget + 1);
            Element wide{};
            for (auto& element : many) wide.children.push_back(&element);
            auto calls = std::make_shared<Calls>();
            LookTree<Fake> tree(Fake{calls}, 0, std::nullopt);
            expect(!walk::holdsNoPassword(tree, &wide), "a copy larger than the node budget is never seen whole");
            LookTree<Fake> pages(Fake{std::make_shared<Calls>()}, 0, std::nullopt);
            expect(walk::lookForExcludedPage(pages, &wide, Exclusions{}, true) == walk::PageLook::notSeenWhole,
                "a page look over more elements than the node budget is not seen whole");
            wide.children.resize(budget - 1);
            LookTree<Fake> within(Fake{std::make_shared<Calls>()}, 0, std::nullopt);
            expect(walk::holdsNoPassword(within, &wide), "a copy within the node budget is seen whole");
        }
        {
            // A live tree (a field read's look over its window, which never goes inside a page): no copy at all,
            // each element asked of the provider, and an excluded page under the root still found.
            paragraph.excludedPage = true;
            auto calls = std::make_shared<Calls>();
            LookTree<Fake> tree(Fake{calls}, 0, 200, true);
            expect(walk::lookForExcludedPage(tree, &field, Exclusions{}, false) == walk::PageLook::excluded,
                "a live look finds an excluded page under its root");
            expect(calls->copies.empty() && calls->liveSteps > 0 && calls->cachedReads == 0,
                "a live look makes no copy and asks the provider for each element");
            paragraph.excludedPage.reset();
            auto late = std::make_shared<Calls>();
            late->clock = 301;
            LookTree<Fake> spent(Fake{late}, 100, 200, true);
            expect(walk::lookForExcludedPage(spent, &field, Exclusions{}, false) == walk::PageLook::notSeenWhole && late->liveSteps == 0,
                "a live look with no time left asks for no element and is not seen whole");
        }
        std::cout << "LOOK_TREE_TESTS_PASS\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
