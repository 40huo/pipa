// Blackboard 全局统一黑板视图：跨项目知识搜索、阅读编辑（CAS 乐观锁）与标签浏览
import { Scroll, Text, View } from "nsh";
import {
  activeBbDraft,
  activeBbEntry,
  bbHits,
  bbQuery,
  openBlackboardEntry,
  saveBlackboardEntry,
  searchBlackboard,
} from "../client/store";
import {
  Badge,
  Button,
  colors,
  ComposerInput,
  EmptyState,
  Field,
  Press,
  radius,
  scrollbarTheme,
} from "../ui";

export function BlackboardView(props: { compact?: boolean }) {
  return (
    <View style={{ flex: 1, flexDirection: props.compact ? "column" : "row" }}>
      {/* 左侧全局检索与条目列表 */}
      <View
        style={{
          width: props.compact ? "100%" : 280,
          borderRightWidth: props.compact ? 0 : 1,
          borderBottomWidth: props.compact ? 1 : 0,
          borderColor: colors.border,
          padding: 12,
          gap: 10,
          backgroundColor: colors.sidebar,
        }}
      >
        <View style={{ flexDirection: "row", gap: 6 }}>
          <View style={{ flex: 1 }}>
            <Field
              testID="bb-search-input"
              value={bbQuery()}
              onChange={(v) => void searchBlackboard(v)}
              placeholder="全局检索统一黑板..."
            />
          </View>
          <Button
            testID="bb-search-btn"
            label="搜"
            size="small"
            variant="secondary"
            onPress={() => void searchBlackboard(bbQuery())}
          />
        </View>
        <Scroll style={{ flex: 1 }} scrollbar={scrollbarTheme}>
          <View style={{ gap: 6 }}>
            <Each of={bbHits()}>
              {(hit) => (
                <Press
                  testID={`bb-hit-${hit().uri}`}
                  onPress={() => void openBlackboardEntry(hit().uri)}
                  style={{
                    padding: 10,
                    borderRadius: radius.control,
                    backgroundColor:
                      activeBbEntry()?.uri === hit().uri ? colors.raised : "transparent",
                    gap: 4,
                  }}
                >
                  <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>
                    {hit().title}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.muted }}>{hit().uri}</Text>
                </Press>
              )}
            </Each>
          </View>
        </Scroll>
      </View>

      {/* 右侧黑板详情与 CAS 编辑区 */}
      <View style={{ flex: 1, padding: 16, gap: 12, minWidth: 0 }}>
        <If
          when={activeBbEntry() !== null}
          else={
            <EmptyState
              icon="brain"
              title="选择一条黑板知识"
              description="所有项目与任务共享同一座个人黑板，支持 [[WikiLink]] 双链与 Obsidian 双向同步。"
            />
          }
        >
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
            }}
          >
            <View style={{ gap: 2 }}>
              <Text style={{ fontSize: 16, fontWeight: "600", color: colors.text }}>
                {activeBbEntry()?.title ?? ""}
              </Text>
              <Text style={{ fontSize: 12, color: colors.muted }}>
                {`${activeBbEntry()?.uri ?? ""} · rev ${activeBbEntry()?.rev ?? 1}`}
              </Text>
            </View>
            <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <Badge label={`seq #${activeBbEntry()?.bbSeq ?? 0}`} tone="neutral" />
              <Button
                testID="bb-save-btn"
                label="原子保存"
                variant="accent"
                size="small"
                onPress={() => void saveBlackboardEntry()}
              />
            </View>
          </View>
          <View style={{ flex: 1 }}>
            <ComposerInput
              testID="bb-editor-input"
              value={activeBbDraft()}
              onChange={(v) => activeBbDraft.set(v)}
              placeholder="Markdown 正文（支持 [[WikiLink]] 与 > [!pipa] 批注）..."
            />
          </View>
        </If>
      </View>
    </View>
  );
}
