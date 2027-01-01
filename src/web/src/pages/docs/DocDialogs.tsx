import type { DocKind } from "@pipa/protocol";
import { AlertCircle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import type { useDocs } from "./useDocs.ts";

const DOC_KIND_ITEMS: Array<{ value: DocKind; label: string }> = [
  { value: "global", label: "通用文档" },
  { value: "project_doc", label: "项目文档" },
  { value: "template", label: "模板" },
];

export function DocDialogs({
  lockedProjectId, saveNote, setSaveNote, saveNoteDialogOpen, setSaveNoteDialogOpen, createOpen,
  setCreateOpen, newTitle, setNewTitle, newUri, setNewUri, newKind, setNewKind, newProjectId,
  setNewProjectId, createError, projectItems, saveMutation, createDocMutation,
}: ReturnType<typeof useDocs>["dialogs"]) {
  return (
    <>
      {/* 新建文档弹窗 */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogPopup className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>新建文档</DialogTitle>
            <DialogDescription>
              支持完整 GFM 表格、YAML Front Matter 与版本历史。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form
              id="create-doc-form"
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                createDocMutation.mutate();
              }}
            >
              {createError ? (
                <Alert variant="error">
                  <AlertCircle />
                  <AlertTitle>创建失败</AlertTitle>
                  <AlertDescription>{createError}</AlertDescription>
                </Alert>
              ) : null}
              <Field>
                <FieldLabel>文档标题 *</FieldLabel>
                <Input
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="例如：架构决策记录"
                  autoFocus
                />
              </Field>
              <Field>
                <FieldLabel>自定义 URI</FieldLabel>
                <Input
                  value={newUri}
                  onChange={(e) => setNewUri(e.target.value)}
                  placeholder="bb://global/adr-001.md"
                  className="font-mono"
                />
                <FieldDescription>留空将根据标题自动生成 bb:// 路径。</FieldDescription>
              </Field>
              {!lockedProjectId ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>归属项目</FieldLabel>
                    <Select
                      items={projectItems}
                      value={newProjectId}
                      onValueChange={(v) => {
                        if (v) setNewProjectId(v);
                      }}
                    >
                      <SelectTrigger aria-label="归属项目">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {projectItems.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>文档类型</FieldLabel>
                    <Select
                      items={DOC_KIND_ITEMS}
                      value={newKind}
                      onValueChange={(v) => {
                        if (v) setNewKind(v);
                      }}
                    >
                      <SelectTrigger aria-label="文档类型">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {DOC_KIND_ITEMS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </Field>
                </div>
              ) : null}
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="create-doc-form" loading={createDocMutation.isPending}>
              创建文档
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* 带提交说明保存 */}
      <Dialog open={saveNoteDialogOpen} onOpenChange={setSaveNoteDialogOpen}>
        <DialogPopup className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>带提交说明保存</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <form
              id="save-note-form"
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                saveMutation.mutate(saveNote.trim() || undefined);
              }}
            >
              <Field>
                <FieldLabel>提交说明</FieldLabel>
                <Input
                  value={saveNote}
                  onChange={(e) => setSaveNote(e.target.value)}
                  placeholder="例如：补充 API 表格与回滚说明"
                  autoFocus
                />
              </Field>
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="save-note-form" loading={saveMutation.isPending}>
              保存
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
